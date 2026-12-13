// Architectural invariants for RequestTrace:
// - Anti-amplification: accumulates all pipeline steps in RAM (zero per-step network I/O, capped at
//   256 events per handle) and flushes exactly ONE batched envelope in `finally` via `finish(sink)`.
// - End-to-end correlation propagates a time-sortable UUIDv7 `traceId` via `x-mosetta-trace-id`.
// - Downstream `telemetry-ingest` enforces drop-on-overload (ClickHouse supports `ON CLUSTER` /
//   `ReplicatedMergeTree`) so telemetry never slows down or blocks production traffic.
import { TelemetrySanitizer } from './sanitize';
import type { TelemetryEventToken } from './schemaValidator';
import type { TTelemetryFieldsDef, TTelemetryPayloadOf } from './schemaTypes';
import { TelemetrySchemaValidator } from './schemaValidator';
import type {
  ITelemetry,
  ITelemetryContext,
  ITelemetryEvent,
  ITelemetryEventInput,
  ITelemetrySink,
  TTelemetryLevel,
  TTelemetryStage,
} from './types';
import { TraceIdGenerator } from './uuidv7';

/** Standard HTTP header carrying the distributed UUIDv7 trace ID across server/action hops. */
export const TRACE_ID_HEADER = 'x-mosetta-trace-id';

export type TTelemetryLogArgs = [
  level: TTelemetryLevel,
  message: string,
  attrs?: Record<string, unknown>,
  name?: string,
];

export type TRequestTraceErrorArgs = [
  name: string,
  stage: TTelemetryStage,
  err: unknown,
  attrs?: Record<string, unknown>,
  statusCode?: number,
];

/** Safe no-op telemetry handle used when a host does not attach telemetry. */
export const NOOP_TELEMETRY: ITelemetry = {
  traceId: '',
  emit() { /* no-op */ },
  event() { /* no-op */ },
  log() { /* no-op */ },
  metric() { /* no-op */ },
  error() { /* no-op */ },
  child() {
    return NOOP_TELEMETRY;
  },
};

function mergeContext(base: ITelemetryContext, next: ITelemetryContext): ITelemetryContext {
  return {
    ...base,
    ...next,
    ...(base.tile || next.tile ? { tile: { ...base.tile, ...next.tile } } : {}),
  };
}

function buildErrorEventInput(
  err: unknown,
  context: ITelemetryContext,
  options: {
    readonly name: string;
    readonly stage?: TTelemetryStage;
    readonly statusCode?: number;
    readonly durationMs?: number;
    readonly attrs?: Record<string, unknown>;
  },
): ITelemetryEventInput {
  const info = TelemetrySanitizer.extractErrorInfo(err);
  const fp = TelemetrySanitizer.errorFingerprint({
    tileBrand: context.tile?.brand,
    tileName: context.tile?.name,
    tileSide: context.tile?.side,
    errorName: info.name,
    message: info.message,
  });
  return {
    kind: 'error',
    level: 'error',
    name: options.name,
    ...(options.stage ? { stage: options.stage } : {}),
    ...(options.statusCode !== undefined ? { statusCode: options.statusCode } : {}),
    ...(options.durationMs !== undefined ? { durationMs: options.durationMs } : {}),
    message: `${info.name}: ${info.message}`,
    errorFingerprint: fp,
    attrs: {
      ...options.attrs,
      errorName: info.name,
      ...(info.code ? { errorCode: info.code } : {}),
      ...(info.stack ? { stack: info.stack } : {}),
    },
  };
}

/** Scoped telemetry handle bound to a default context and event emitter callback. */
export class TelemetryHandle implements ITelemetry {
  readonly traceId: string;

  readonly flush?: () => Promise<void>;

  private readonly emitFn: (event: ITelemetryEvent) => void;

  private readonly context: ITelemetryContext;

  constructor(
    emitFn: (event: ITelemetryEvent) => void,
    context: ITelemetryContext = {},
    flushFn?: () => Promise<void>,
  ) {
    this.emitFn = emitFn;
    this.context = context;
    this.traceId = context.traceId ?? '';
    if (flushFn) this.flush = flushFn;
  }

  private push(input: ITelemetryEventInput): void {
    const normalized = TelemetrySanitizer.normalizeEvent(input, this.context);
    if (normalized) this.emitFn(normalized);
  }

  emit<F extends TTelemetryFieldsDef>(
    token: TelemetryEventToken<F>,
    payload: TTelemetryPayloadOf<F>,
    extra?: Partial<ITelemetryEventInput>,
  ): void {
    const validated = TelemetrySchemaValidator.validateEventAttrs(token.schema, payload);
    this.push({
      ...extra,
      kind: extra?.kind ?? token.kind,
      ...(token.stage && !extra?.stage ? { stage: token.stage } : {}),
      name: token.name,
      attrs: validated.attrs,
    });
  }

  event(name: string, attrs?: Record<string, unknown>, extra?: Partial<ITelemetryEventInput>): void {
    this.push({ ...extra, kind: extra?.kind ?? 'event', name, ...(attrs ? { attrs } : {}) });
  }

  log(...args: TTelemetryLogArgs): void {
    const [level, message, attrs, name = 'log'] = args;
    this.push({ kind: 'log', level, name, message, ...(attrs ? { attrs } : {}) });
  }

  metric(name: string, value: number, attrs?: Record<string, unknown>): void {
    this.push({ kind: 'metric', level: 'info', name, durationMs: value, attrs: { ...attrs, value } });
  }

  error(err: unknown, attrs?: Record<string, unknown>, name = 'error'): void {
    this.push(buildErrorEventInput(err, this.context, { name, attrs }));
  }

  child(next: ITelemetryContext): ITelemetry {
    return new TelemetryHandle(this.emitFn, mergeContext(this.context, next), this.flush);
  }
}

/**
 * Per-request server envelope: accumulates steps (request.start -> passed -> route -> ssr -> end)
 * in memory with zero per-step I/O and flushes once at request completion.
 */
export class RequestTrace {
  readonly traceId: string;

  readonly startedAt: number;

  private context: ITelemetryContext;

  private readonly events: ITelemetryEvent[] = [];

  private finished = false;

  constructor(initial: ITelemetryContext = {}, nowMs: number = Date.now()) {
    this.startedAt = nowMs;
    this.traceId = initial.traceId && initial.traceId.trim() ? initial.traceId.trim() : TraceIdGenerator.newTraceId(nowMs);
    this.context = { ...initial, traceId: this.traceId };
  }

  get currentContext(): ITelemetryContext {
    return this.context;
  }

  /** Enrich context as request passes gatekeeper, project resolution, and page routing. */
  enrich(patch: ITelemetryContext): void {
    this.context = mergeContext(this.context, patch);
  }

  /** Record a pipeline step (e.g. request.start, request.passed, route.matched, ssr.render). */
  step(name: string, stage: TTelemetryStage, extra: Omit<ITelemetryEventInput, 'name' | 'stage'> = {}): void {
    const now = Date.now();
    const ev = TelemetrySanitizer.normalizeEvent(
      {
        ...extra,
        name,
        stage,
        kind: extra.kind ?? 'event',
        durationMs: extra.durationMs ?? (now - this.startedAt),
      },
      this.context,
      now,
    );
    if (ev) this.events.push(ev);
  }

  /** Record a structured error step inside this request envelope. */
  error(...args: TRequestTraceErrorArgs): void {
    const [name, stage, err, attrs, statusCode = 500] = args;
    const now = Date.now();
    const input = buildErrorEventInput(err, this.context, {
      name,
      stage,
      statusCode,
      durationMs: now - this.startedAt,
      attrs,
    });
    const ev = TelemetrySanitizer.normalizeEvent(input, this.context, now);
    if (ev) this.events.push(ev);
  }

  /** Obtain an ITelemetry handle bound to this request envelope (e.g. for server actions or SSR). */
  handle(subContext: ITelemetryContext = {}): ITelemetry {
    return new TelemetryHandle((ev) => {
      if (this.events.length < 256) this.events.push(ev);
    }, mergeContext(this.context, subContext));
  }

  /** Return all collected events backfilled with final resolved project/route/page metadata. */
  toEvents(): readonly ITelemetryEvent[] {
    const ctx = this.context;
    return this.events.map((ev) => ({
      ...ev,
      projectId: ev.projectId || ctx.projectId || '',
      visitorHash: ev.visitorHash || ctx.visitorHash || '',
      host: ev.host || ctx.host || '',
      route: ev.route || ctx.route || '',
      pageId: ev.pageId || ctx.pageId || '',
      path: ev.path || ctx.path || '',
    }));
  }

  /** Finalize the trace once and hand all accumulated events to the host sink. */
  finish(sink: ITelemetrySink | null | undefined, statusCode?: number, extraAttrs?: Record<string, unknown>): void {
    if (this.finished) return;
    this.finished = true;
    if (!sink) return;
    if (statusCode !== undefined) {
      this.step('request.end', 'edge', {
        statusCode,
        level: statusCode >= 500 ? 'error' : statusCode >= 400 ? 'warn' : 'info',
        ...(extraAttrs ? { attrs: extraAttrs } : {}),
      });
    }
    const batch = this.toEvents();
    if (batch.length > 0) sink.emit(batch);
  }
}
