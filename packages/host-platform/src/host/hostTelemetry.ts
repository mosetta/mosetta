import type { IFactoryTelemetry } from '@mosetta/server/factoryGate';
import { EXPERIMENTS_ATTR, EXPERIMENTS_PREVIEW_ATTR, RequestTrace, TRACE_ID_HEADER } from '@mosetta/telemetry-core';
import { HttpTelemetrySink } from '@mosetta/telemetry-core/http';
import { TelemetryTokenService } from '@mosetta/telemetry-core/token';
import { HOST_PROJECT } from './hostConfigTypes';
import type { IHostConfig, IHostTelemetry } from './hostConfigTypes';

export const TELEMETRY_BEACON_PATH = '/__mosetta__/t';

export interface ITelemetryEnv {
  readonly TELEMETRY_INGEST_URL?: string;
  readonly TELEMETRY_INGEST_SECRET?: string;
}

export interface IHostRequestTraceSession {
  readonly trace: RequestTrace | null;
  readonly factoryTelemetry: IFactoryTelemetry | undefined;
  finish(statusCode: number): void;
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
    path: options.isAction ? url.pathname : (url.pathname + url.search),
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

  const factoryTelemetry: IFactoryTelemetry = {
    trace,
    projectId,
    emitEvents: (events) => {
      if (!events.length) return;
      telemetryHost.sink.emit(events);
      const flushed = telemetryHost.sink.flush?.();
      if (flushed) options.waitUntil?.(flushed.catch(() => undefined));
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
    finish: (statusCode: number): void => {
      trace.finish(telemetryHost.sink, statusCode);
      const flushed = telemetryHost.sink.flush?.();
      if (flushed) options.waitUntil?.(flushed.catch(() => undefined));
    },
  };
}
