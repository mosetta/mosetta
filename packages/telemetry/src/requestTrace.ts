import { errorFingerprint, extractErrorInfo, normalizeEvent } from './sanitize';
import { validateEventAttrs } from './schema';
import type { ITelemetry, ITelemetryContext, ITelemetryEvent, ITelemetryEventInput, ITelemetrySink, TTelemetryLevel, TTelemetryStage } from './types';
import { newTraceId } from './uuidv7';

/** Standard HTTP header carrying the distributed UUIDv7 trace ID across server/action hops. */
export const TRACE_ID_HEADER = 'x-mosetta-trace-id';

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

/** Build an ITelemetry handle over any event emitter callback with bound default context. */
export function createTelemetryHandle(
  emit: (event: ITelemetryEvent) => void,
  context: ITelemetryContext = {},
  flushFn?: () => Promise<void>,
): ITelemetry {
  const traceId = context.traceId ?? '';
  const push = (input: ITelemetryEventInput): void => {
    const normalized = normalizeEvent(input, context);
    if (normalized) emit(normalized);
  };

  return {
    traceId,
    emit(token, payload, extra) {
      const validated = validateEventAttrs(token.schema, payload);
      push({
        ...extra,
        kind: extra?.kind ?? token.kind,
        ...(token.stage && !extra?.stage ? { stage: token.stage } : {}),
        name: token.name,
        attrs: validated.attrs,
      });
    },
    event(name, attrs, extra) {
      push({ ...extra, kind: extra?.kind ?? 'event', name, ...(attrs ? { attrs } : {}) });
    },
    log(level: TTelemetryLevel, message: string, attrs?: Record<string, unknown>, name = 'log') {
      push({ kind: 'log', level, name, message, ...(attrs ? { attrs } : {}) });
    },
    metric(name: string, value: number, attrs?: Record<string, unknown>) {
      push({ kind: 'metric', level: 'info', name, durationMs: value, attrs: { ...attrs, value } });
    },
    error(err: unknown, attrs?: Record<string, unknown>, name = 'error') {
      const info = extractErrorInfo(err);
      const fp = errorFingerprint({
        tileBrand: context.tile?.brand,
        tileName: context.tile?.name,
        tileSide: context.tile?.side,
        errorName: info.name,
        message: info.message,
      });
      push({
        kind: 'error',
        level: 'error',
        name,
        message: `${info.name}: ${info.message}`,
        errorFingerprint: fp,
        attrs: {
          ...attrs,
          errorName: info.name,
          ...(info.code ? { errorCode: info.code } : {}),
          ...(info.stack ? { stack: info.stack } : {}),
        },
      });
    },
    child(next) {
      return createTelemetryHandle(emit, mergeContext(context, next), flushFn);
    },
    ...(flushFn ? { flush: flushFn } : {}),
  };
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
    this.traceId = initial.traceId && initial.traceId.trim() ? initial.traceId.trim() : newTraceId(nowMs);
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
    const ev = normalizeEvent(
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
  error(name: string, stage: TTelemetryStage, err: unknown, attrs?: Record<string, unknown>, statusCode = 500): void {
    const info = extractErrorInfo(err);
    const now = Date.now();
    const ev = normalizeEvent(
      {
        kind: 'error',
        level: 'error',
        name,
        stage,
        statusCode,
        durationMs: now - this.startedAt,
        message: `${info.name}: ${info.message}`,
        errorFingerprint: errorFingerprint({
          tileBrand: this.context.tile?.brand,
          tileName: this.context.tile?.name,
          tileSide: this.context.tile?.side,
          errorName: info.name,
          message: info.message,
        }),
        attrs: {
          ...attrs,
          errorName: info.name,
          ...(info.code ? { errorCode: info.code } : {}),
          ...(info.stack ? { stack: info.stack } : {}),
        },
      },
      this.context,
      now,
    );
    if (ev) this.events.push(ev);
  }

  /** Obtain an ITelemetry handle bound to this request envelope (e.g. for server actions or SSR). */
  handle(subContext: ITelemetryContext = {}): ITelemetry {
    return createTelemetryHandle((ev) => {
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
