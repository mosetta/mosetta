import type { IFactoryTelemetry } from '@mosetta/server/factoryGate';
import { EXPERIMENTS_ATTR, EXPERIMENTS_PREVIEW_ATTR, RequestTrace, TRACE_ID_HEADER } from '@mosetta/telemetry-core';
import { HttpTelemetrySink } from '@mosetta/telemetry-core/http';
import { TelemetryTokenService } from '@mosetta/telemetry-core/token';
import { flushHostTrace, groupHostTraces } from './traceDelivery';
import { HOST_PROJECT } from './hostConfigTypes';
import type { IHostConfig, IHostTelemetry } from './hostConfigTypes';

export const TELEMETRY_BEACON_PATH = '/__mosetta__/t';

const RUNNER_PHASES = new Set(['epoch', 'generation', 'icon', 'block', 'catalog', 'route', 'compose', 'render', 'admission', 'cache']);
const PRE_ROUTE_PHASES = ['icon', 'cache'] as const;
const INNER_ROUTE_PHASES = ['catalog', 'block', 'compose', 'admission'] as const;

export interface IRunnerTimingBounds {
  readonly runnerStartOffsetMs?: number;
  readonly runnerEndOffsetMs?: number;
}

function placeSequentialPhases(
  names: readonly string[],
  durations: ReadonlyMap<string, number>,
  state: { readonly offsets: Map<string, number>; cursor: number; readonly maxEnd?: number },
): void {
  for (const name of names) {
    const dur = durations.get(name);
    if (dur === undefined) continue;
    const offset = state.maxEnd !== undefined ? Math.min(state.cursor, Math.max(0, state.maxEnd - dur)) : state.cursor;
    state.offsets.set(name, offset);
    state.cursor += dur;
  }
}

function computeRunnerPhaseOffsets(
  durations: ReadonlyMap<string, number>,
  bounds: IRunnerTimingBounds = {},
): ReadonlyMap<string, number> {
  const offsets = new Map<string, number>();
  const start = Math.max(0, bounds.runnerStartOffsetMs ?? 0);
  const epochDur = durations.get('epoch');
  const genDur = durations.get('generation');
  if (epochDur !== undefined) offsets.set('epoch', start);
  if (genDur !== undefined) offsets.set('generation', start);
  const state = { offsets, cursor: start + Math.max(epochDur ?? 0, genDur ?? 0) };
  placeSequentialPhases(PRE_ROUTE_PHASES, durations, state);

  const routeDur = durations.get('route');
  if (routeDur !== undefined) {
    offsets.set('route', state.cursor);
    placeSequentialPhases(INNER_ROUTE_PHASES, durations, { offsets, cursor: state.cursor, maxEnd: state.cursor + routeDur });
    state.cursor += routeDur;
  } else {
    placeSequentialPhases(INNER_ROUTE_PHASES, durations, state);
  }

  const renderDur = durations.get('render');
  if (renderDur !== undefined) {
    const end = bounds.runnerEndOffsetMs;
    offsets.set('render', end !== undefined && end >= state.cursor + renderDur ? Math.max(state.cursor, end - renderDur) : state.cursor);
  }
  return offsets;
}

/** Only known numeric timings. Never forward descriptions or arbitrary response headers. */
export function runnerPhases(
  response: Response,
  record: (name: string, durationMs: number, offsetMs: number) => void,
  bounds: IRunnerTimingBounds = {},
): void {
  const header = response.headers.get('server-timing');
  if (!header || header.length > 4096) return;
  const parsed: Array<{ readonly name: string; readonly duration: number }> = [];
  const durations = new Map<string, number>();
  for (const match of header.matchAll(/(?:^|,)\s*([a-z]+);dur=(\d+)(?:;desc="[^"]*")?(?=,|$)/g)) {
    const name = match[1];
    const duration = Number(match[2]);
    if (!RUNNER_PHASES.has(name) || durations.has(name) || !Number.isSafeInteger(duration)) continue;
    durations.set(name, duration);
    parsed.push({ name, duration });
  }
  if (parsed.length === 0) return;
  const offsets = computeRunnerPhaseOffsets(durations, bounds);
  for (const { name, duration } of parsed) {
    record(name, duration, offsets.get(name) ?? 0);
  }
}

function recordRunnerResponsePhases(
  trace: RequestTrace,
  response: Response | undefined,
  options: { readonly isAction?: boolean; readonly runnerStartedAt?: number },
): void {
  if (!response || (!options.isAction && !response.headers.get('content-type')?.includes('text/html'))) return;
  const now = Date.now();
  const bounds: IRunnerTimingBounds = {
    runnerStartOffsetMs: options.runnerStartedAt !== undefined ? Math.max(0, options.runnerStartedAt - trace.startedAt) : 0,
    runnerEndOffsetMs: Math.max(0, now - trace.startedAt),
  };
  runnerPhases(response, (phase, durationMs, offsetMs) => {
    trace.step('runner.phase', options.isAction ? 'action' : 'ssr', { durationMs, attrs: { phase, offsetMs } });
  }, bounds);
}

const WORKER_DECISIONS = new Set([
  'site-busy', 'system-busy', 'cooldown', 'warm-busy', 'pool-busy', 'crash',
  'overlap-new', 'overlap-reuse', 'overlap-fresh',
]);

/** Count only exceptional admission paths. This is a decision, not a wait interval. */
export function workerDecision(trace: RequestTrace, stage: 'action' | 'ssr', reason: string): void {
  if (WORKER_DECISIONS.has(reason)) trace.step('worker.admission', stage, { durationMs: 0, attrs: { reason } });
}

export interface ITelemetryEnv {
  readonly TELEMETRY_INGEST_URL?: string;
  readonly TELEMETRY_INGEST_SECRET?: string;
}

export interface IHostRequestTraceSession {
  readonly trace: RequestTrace | null;
  readonly factoryTelemetry: IFactoryTelemetry | undefined;
  markRunnerStart?(): void;
  finish(statusCode: number, response?: Response): void;
}

const sinkCache = new Map<string, HttpTelemetrySink>();
const invocationSinks = new WeakMap<object, { url: string; secret: string; sink: HttpTelemetrySink }>();

interface ITelemetryOptions {
  readonly flushIntervalMs?: number;
  /** Fetches and timers belong to this invocation. Never share a flush chain across owners. */
  readonly invocation?: object;
}

/** Build portable host telemetry bindings from env (returns null when TELEMETRY_INGEST_URL/SECRET are unset). */
export function hostTelemetryOf(env: ITelemetryEnv, options: ITelemetryOptions = {}): IHostTelemetry | null {
  const ingestUrl = env.TELEMETRY_INGEST_URL?.trim() ?? '';
  const secret = env.TELEMETRY_INGEST_SECRET?.trim() ?? '';
  if (!ingestUrl || !secret) return null;
  if (options.invocation) {
    const current = invocationSinks.get(options.invocation);
    if (current?.url === ingestUrl && current.secret === secret) return { sink: current.sink, tokenSecret: secret };
    const sink = new HttpTelemetrySink({ ingestUrl, secret, flushIntervalMs: 0 });
    invocationSinks.set(options.invocation, { url: ingestUrl, secret, sink });
    return { sink, tokenSecret: secret };
  }
  const interval = options.flushIntervalMs ?? 0;
  const cacheKey = `${ingestUrl}|${secret}|${interval}`;
  let sink = sinkCache.get(cacheKey);
  if (!sink) {
    sink = new HttpTelemetrySink({ ingestUrl, secret, flushIntervalMs: interval });
    groupHostTraces(sink, interval);
    sinkCache.set(cacheKey, sink);
  }
  return { sink, tokenSecret: secret };
}

const NOOP_TRACE_SESSION: IHostRequestTraceSession = {
  trace: null,
  factoryTelemetry: undefined,
  finish: () => undefined,
};

/** True for non-editor, non-cabinet user ServerAction routes that should emit project telemetry. */
export function isExternalServerAction(pathname: string): boolean {
  if (!pathname.startsWith('/api/server-action/')) return false;
  return !pathname.startsWith('/api/server-action/@mosetta/editor@')
    && !pathname.startsWith('/api/server-action/@mosetta/editor/')
    && !pathname.startsWith('/api/server-action/@mosetta/platform@')
    && !pathname.startsWith('/api/server-action/@mosetta/platform/');
}

/** Initialize per-request edge telemetry tracing for public host traffic (no-op when disabled). */
export async function startHostRequestTrace(
  request: Request,
  config: IHostConfig,
  options: { readonly enabled: boolean; readonly isAction?: boolean; readonly waitUntil?: (work: Promise<unknown>) => void },
): Promise<IHostRequestTraceSession> {
  if (!options.enabled) return NOOP_TRACE_SESSION;
  const url = new URL(request.url);
  const projectId = config.projectId ?? HOST_PROJECT;
  const trace = new RequestTrace({
    projectId,
    traceId: request.headers.get(TRACE_ID_HEADER) || undefined,
    host: url.host,
    path: url.pathname,
    stage: options.isAction ? 'action' : 'edge',
  });
  const telemetryHost = config.telemetry;
  if (!telemetryHost) {
    // Correlation-only session: stamps X-Mosetta-Trace-Id and error JSON traceId without requiring a sink.
    return {
      trace,
      factoryTelemetry: { trace, projectId },
      finish: () => undefined,
    };
  }
  const ip = config.clientIp?.(request) ?? '';
  const ua = request.headers.get('user-agent') ?? '';
  if (telemetryHost.tokenSecret) {
    const vh = await TelemetryTokenService.dailyVisitorHash({
      secret: telemetryHost.tokenSecret,
      projectId,
      ip,
      userAgent: ua,
    }).catch(() => '');
    if (vh) trace.enrich({ visitorHash: vh });
  }
  trace.step('request.start', 'edge', { attrs: { method: request.method } });

  const publish = (send: () => void): void => {
    try {
      send();
      const flushed = flushHostTrace(telemetryHost.sink);
      if (flushed) options.waitUntil?.(flushed.catch(() => undefined));
    } catch {
      // safe: neither isolate delivery nor finalizing the request may affect the response.
    }
  };
  const factoryTelemetry: IFactoryTelemetry = {
    onWorkerDecision: reason => workerDecision(trace, options.isAction ? 'action' : 'ssr', reason),
    trace,
    projectId,
    emitEvents: (events) => {
      if (events.length) publish(() => telemetryHost.sink.emit(events));
    },
    ...(!options.isAction && telemetryHost.tokenSecret ? {
      clientConfigFor: async ({ route, pageId }) => {
        const ingestUrl = TELEMETRY_BEACON_PATH;
        const scopeAttrs = trace.currentContext.attrs;
        const experiments = scopeAttrs?.[EXPERIMENTS_ATTR];
        const ingestToken = await TelemetryTokenService.signIngestToken({
          projectId,
          traceId: trace.traceId,
          route,
          pageId,
          visitorHash: trace.currentContext.visitorHash,
          // The page's vouched experiments travel signed: browser events carry them as attrs.
          ...(typeof experiments === 'string' && experiments ? { experiments } : {}),
          ...(scopeAttrs?.[EXPERIMENTS_PREVIEW_ATTR] === true ? { experimentsPreview: true } : {}),
          exp: Math.floor(Date.now() / 1000) + 1800,
        }, telemetryHost.tokenSecret!);
        return { ingestUrl, ingestToken, traceId: trace.traceId, projectId, route, pageId };
      },
    } : {}),
  };

  let runnerStartedAt: number | undefined;
  return {
    trace,
    factoryTelemetry,
    markRunnerStart: (): void => {
      if (runnerStartedAt === undefined) runnerStartedAt = Date.now();
    },
    finish: (statusCode: number, response?: Response): void => publish(() => {
      // request.end is elapsed wall time. Individual runner phases can overlap.
      recordRunnerResponsePhases(trace, response, { isAction: options.isAction, runnerStartedAt });
      trace.finish(telemetryHost.sink, statusCode);
    }),
  };
}
