import type { IFactoryTelemetry } from '@mosetta/server/factoryGate';
import { EXPERIMENTS_ATTR, EXPERIMENTS_PREVIEW_ATTR, RequestTrace, TRACE_ID_HEADER } from '@mosetta/telemetry-core';
import { HttpTelemetrySink } from '@mosetta/telemetry-core/http';
import { TelemetryTokenService } from '@mosetta/telemetry-core/token';
import { flushHostTrace, groupHostTraces } from './traceDelivery';
import { HOST_PROJECT } from './hostConfigTypes';
import type { IHostConfig, IHostTelemetry } from './hostConfigTypes';

export const TELEMETRY_BEACON_PATH = '/__mosetta__/t';

const RUNNER_PHASES = new Set(['epoch', 'generation', 'icon', 'block', 'catalog', 'route', 'compose', 'render', 'admission', 'cache']);

/** Only known numeric timings. Never forward descriptions or arbitrary response headers. */
export function runnerPhases(response: Response, record: (name: string, durationMs: number) => void): void {
  const header = response.headers.get('server-timing');
  if (!header || header.length > 4096) return;
  const seen = new Set<string>();
  for (const match of header.matchAll(/(?:^|,)\s*([a-z]+);dur=(\d+)(?:;desc="[^"]*")?(?=,|$)/g)) {
    const name = match[1];
    const duration = Number(match[2]);
    if (!RUNNER_PHASES.has(name) || seen.has(name) || !Number.isSafeInteger(duration)) continue;
    seen.add(name);
    record(name, duration);
  }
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
  finish(statusCode: number, response?: Response): void;
}

const sinkCache = new Map<string, HttpTelemetrySink>();
/** Build portable host telemetry bindings from env (returns null when TELEMETRY_INGEST_URL/SECRET are unset). */
export function hostTelemetryOf(env: ITelemetryEnv, options: { readonly flushIntervalMs?: number } = {}): IHostTelemetry | null {
  const ingestUrl = env.TELEMETRY_INGEST_URL?.trim() ?? '';
  const secret = env.TELEMETRY_INGEST_SECRET?.trim() ?? '';
  if (!ingestUrl || !secret) return null;
  const cacheKey = `${ingestUrl}|${secret}|${options.flushIntervalMs ?? 0}`;
  let sink = sinkCache.get(cacheKey);
  if (!sink) {
    sink = new HttpTelemetrySink({ ingestUrl, secret, flushIntervalMs: options.flushIntervalMs ?? 0 });
    groupHostTraces(sink, options.flushIntervalMs ?? 0);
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

  return {
    trace,
    factoryTelemetry,
    finish: (statusCode: number, response?: Response): void => publish(() => {
      if (response && (options.isAction || response.headers.get('content-type')?.includes('text/html'))) {
        // request.end is elapsed wall time. Individual runner phases can overlap.
        runnerPhases(response, (phase, durationMs) => {
          trace.step('runner.phase', options.isAction ? 'action' : 'ssr', { durationMs, attrs: { phase } });
        });
      }
      trace.finish(telemetryHost.sink, statusCode);
    }),
  };
}
