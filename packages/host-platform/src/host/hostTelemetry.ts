import { isValidAttrKey } from '@mosetta/telemetry';
import type { ITelemetryAttrFilter, TTelemetryKind, TTelemetryLevel, TTelemetryStage } from '@mosetta/telemetry';
import { TelemetryQueryError } from '@mosetta/telemetry/query';
import { HttpTelemetryReader, HttpTelemetrySink } from '@mosetta/telemetry/remote';
import type { ITelemetryReader } from '@mosetta/telemetry/remote';
import type { IHostTelemetry } from './hostConfigTypes';

export const TELEMETRY_PATH = '/__mosetta__/telemetry';
export const TELEMETRY_BEACON_PATH = '/__mosetta__/t';

export interface ITelemetryEnv {
  readonly TELEMETRY_INGEST_URL?: string;
  readonly TELEMETRY_INGEST_SECRET?: string;
  readonly TELEMETRY_BROWSER_INGEST_URL?: string;
}

const sinkCache = new Map<string, HttpTelemetrySink>();
const readerCache = new Map<string, HttpTelemetryReader>();

/** Build portable host telemetry bindings from env (returns null when TELEMETRY_INGEST_URL/SECRET are unset). */
export function hostTelemetryOf(env: ITelemetryEnv, options: { readonly flushIntervalMs?: number } = {}): IHostTelemetry | null {
  const ingestUrl = env.TELEMETRY_INGEST_URL?.trim() ?? '';
  const secret = env.TELEMETRY_INGEST_SECRET?.trim() ?? '';
  if (!ingestUrl || !secret) return null;
  const cacheKey = `${ingestUrl}|${options.flushIntervalMs ?? 0}`;
  let sink = sinkCache.get(cacheKey);
  if (!sink) {
    sink = new HttpTelemetrySink({ ingestUrl, secret, flushIntervalMs: options.flushIntervalMs ?? 0 });
    sinkCache.set(cacheKey, sink);
  }
  let reader = readerCache.get(ingestUrl);
  if (!reader) {
    reader = new HttpTelemetryReader({ ingestUrl, secret });
    readerCache.set(ingestUrl, reader);
  }
  const browserIngestUrl = env.TELEMETRY_BROWSER_INGEST_URL?.trim() || TELEMETRY_BEACON_PATH;
  return {
    sink,
    reader,
    browserIngestUrl,
    tokenSecret: secret,
  };
}

function parseAttrFilters(params: URLSearchParams): ITelemetryAttrFilter[] {
  const filters: ITelemetryAttrFilter[] = [];
  for (const [k, v] of params.entries()) {
    if (!k.startsWith('attr.')) continue;
    const key = k.slice(5);
    if (!isValidAttrKey(key) || !v) continue;
    filters.push({ key, value: v.slice(0, 256) });
    if (filters.length >= 8) break;
  }
  return filters;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/**
 * Serves editor-only project telemetry routes:
 *   GET /__mosetta__/telemetry/query
 *   GET /__mosetta__/telemetry/pipeline
 *   GET /__mosetta__/telemetry/tail (SSE)
 */
export async function handleHostTelemetry(
  request: Request,
  projectId: string,
  reader: ITelemetryReader | null | undefined,
): Promise<Response> {
  if (!reader) return json(503, { error: { code: 'TELEMETRY_UNAVAILABLE' } });
  if (request.method !== 'GET') return json(405, { error: { code: 'METHOD_NOT_ALLOWED' } });

  const url = new URL(request.url);
  const sub = url.pathname.slice(TELEMETRY_PATH.length) || '/query';
  const p = url.searchParams;

  try {
    if (sub === '/query' || sub === '' || sub === '/') {
      const limitRaw = Number(p.get('limit') ?? '100');
      const offsetRaw = Number(p.get('offset') ?? '0');
      const result = await reader.query({
        projectId,
        ...(p.get('from') ? { from: p.get('from')! } : {}),
        ...(p.get('to') ? { to: p.get('to')! } : {}),
        ...(p.get('q') ? { q: p.get('q')! } : {}),
        ...(p.get('traceId') ? { traceId: p.get('traceId')! } : {}),
        ...(p.get('route') ? { route: p.get('route')! } : {}),
        ...(p.get('name') ? { name: p.get('name')! } : {}),
        ...(p.get('stage') ? { stage: p.get('stage') as TTelemetryStage } : {}),
        ...(p.get('kind') ? { kind: p.get('kind') as TTelemetryKind } : {}),
        ...(p.get('level') ? { level: p.get('level') as TTelemetryLevel } : {}),
        ...(p.get('tileName') ? { tileName: p.get('tileName')! } : {}),
        ...(p.get('errorFingerprint') ? { errorFingerprint: p.get('errorFingerprint')! } : {}),
        ...(p.get('search') ? { search: p.get('search')! } : {}),
        attrFilters: parseAttrFilters(p),
        limit: Number.isFinite(limitRaw) ? limitRaw : 100,
        offset: Number.isFinite(offsetRaw) ? offsetRaw : 0,
      });
      return json(200, result);
    }

    if (sub === '/pipeline') {
      const result = await reader.pipeline({
        projectId,
        ...(p.get('from') ? { from: p.get('from')! } : {}),
        ...(p.get('to') ? { to: p.get('to')! } : {}),
        ...(p.get('q') ? { q: p.get('q')! } : {}),
        ...(p.get('route') ? { route: p.get('route')! } : {}),
        attrFilters: parseAttrFilters(p),
      });
      return json(200, result);
    }

    if (sub === '/aggregate') {
      const result = await reader.aggregate({
        projectId,
        ...(p.get('from') ? { from: p.get('from')! } : {}),
        ...(p.get('to') ? { to: p.get('to')! } : {}),
        q: p.get('q') ?? '',
      });
      return json(200, result);
    }

    if (sub === '/tail') {
      if (!reader.tail) return json(501, { error: { code: 'TELEMETRY_TAIL_UNSUPPORTED' } });
      return await reader.tail(projectId, request.signal, p.get('q') ?? undefined);
    }

    return json(404, { error: { code: 'NOT_FOUND' } });
  } catch (err) {
    if (err instanceof TelemetryQueryError) {
      return json(400, {
        error: {
          code: 'INVALID_QUERY',
          message: err.message,
          offset: err.offset,
        },
      });
    }
    return json(502, {
      error: {
        code: 'TELEMETRY_BACKEND_ERROR',
        message: err instanceof Error ? err.message.slice(0, 200) : 'telemetry query failed',
      },
    });
  }
}
