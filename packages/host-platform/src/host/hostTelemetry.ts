import { StoreConnectors, tileHostsOf } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { isValidAttrKey, newTraceId, normalizeEvent } from '@mosetta/telemetry';
import type { ITelemetryAttrFilter, ITelemetrySink, TTelemetryKind, TTelemetryLevel, TTelemetryStage } from '@mosetta/telemetry';
import { TelemetryQueryError } from '@mosetta/telemetry/query';
import { HttpTelemetryReader, HttpTelemetrySink } from '@mosetta/telemetry/remote';
import type { ITelemetryReader } from '@mosetta/telemetry/remote';
import { buildProjectTelemetryCatalog, validateEventAttrs } from '@mosetta/telemetry/schema';
import type { IDescriptorWithTelemetry, IProjectTelemetryCatalog } from '@mosetta/telemetry/schema';
import type { IHostTelemetry } from './hostConfigTypes';

export const TELEMETRY_PATH = '/__mosetta__/telemetry';
export const TELEMETRY_BEACON_PATH = '/__mosetta__/t';

export interface ITelemetryEnv {
  readonly TELEMETRY_INGEST_URL?: string;
  readonly TELEMETRY_INGEST_SECRET?: string;
  readonly TELEMETRY_BROWSER_INGEST_URL?: string;
}

export interface ITelemetrySchemaOptions {
  readonly providers?: readonly IStoreConnector[];
  readonly disabledDistributions?: readonly string[];
  readonly fetchImpl?: typeof fetch;
  readonly sink?: ITelemetrySink | null;
}

const sinkCache = new Map<string, HttpTelemetrySink>();
const readerCache = new Map<string, HttpTelemetryReader>();
const catalogCache = new Map<string, { readonly at: number; readonly catalog: IProjectTelemetryCatalog }>();
const syncedSchemaHashes = new Map<string, string>();
const CATALOG_TTL_MS = 30_000;

/** Fast check whether this isolate has already synced a project's telemetry schema to the collector. */
export function hasSyncedProjectSchema(projectId: string): boolean {
  return syncedSchemaHashes.has(projectId);
}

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

function connectorSignature(p: IStoreConnector): string {
  const c = p.connector;
  if (c.transport === 'web') return `${p.source ?? ''}:web:${c.url}`;
  if (c.transport === 's3') return `${p.source ?? ''}:s3:${c.endpoint}:${c.bucket}:${c.prefix ?? ''}`;
  return `${p.source ?? ''}:cap:${c.binding}`;
}

/**
 * Load a project's telemetry event catalog (built-in host events + connected palette schemas
 * from `modules.json` across the project's public-code providers).
 */
export async function loadProjectTelemetryCatalog(
  projectId: string,
  options: ITelemetrySchemaOptions = {},
): Promise<IProjectTelemetryCatalog> {
  const providers = (options.providers ?? []).filter((p) => p.store === 'public-code');
  const disabled = new Set(options.disabledDistributions ?? []);
  const cacheKey = `${projectId}|${providers.map(connectorSignature).join(',')}|${[...disabled].sort().join(',')}`;
  const now = Date.now();
  const cached = catalogCache.get(cacheKey);
  if (cached && now - cached.at < CATALOG_TTL_MS) {
    return cached.catalog;
  }

  const descriptors: IDescriptorWithTelemetry[] = [];
  const hosts = tileHostsOf(providers);
  if (hosts.length > 0) {
    const stores = new StoreConnectors(providers, options.fetchImpl);
    const fetched = await Promise.all(hosts.map(async (host) => {
      try {
        const handle = stores.pickIn(host, 'public-code', 'get');
        if (!handle) return [] as IDescriptorWithTelemetry[];
        const res = await handle.get('modules.json');
        if (!res.ok) {
          await res.body?.cancel();
          return [] as IDescriptorWithTelemetry[];
        }
        const value: unknown = await res.json();
        return Array.isArray(value) ? (value as IDescriptorWithTelemetry[]) : [];
      } catch {
        return [] as IDescriptorWithTelemetry[];
      }
    }));

    for (const list of fetched) {
      for (const desc of list) {
        const brand = desc?.reference?.namespace;
        if (brand && disabled.has(brand)) continue;
        descriptors.push(desc);
      }
    }
  }

  const catalog = buildProjectTelemetryCatalog(projectId, descriptors);
  if (catalogCache.size >= 128) {
    const oldest = catalogCache.keys().next().value;
    if (oldest !== undefined) catalogCache.delete(oldest);
  }
  catalogCache.set(cacheKey, { at: now, catalog });
  return catalog;
}

/**
 * Load a project's telemetry catalog and push any declared palette event schemas to the
 * collector (`PUT /v1/schema`) whenever the schema hash changed.
 */
export async function syncProjectTelemetrySchema(
  projectId: string,
  reader: ITelemetryReader | null | undefined,
  options: ITelemetrySchemaOptions = {},
): Promise<IProjectTelemetryCatalog> {
  const catalog = await loadProjectTelemetryCatalog(projectId, options);
  if (reader?.syncSchema && syncedSchemaHashes.get(projectId) !== catalog.schemaHash) {
    const paletteEvents = catalog.groups
      .filter((g) => g.source === 'palette')
      .flatMap((g) => g.events);
    try {
      await reader.syncSchema(projectId, paletteEvents, catalog.schemaHash);
      syncedSchemaHashes.set(projectId, catalog.schemaHash);
    } catch {
      // Best-effort sync: schema endpoint and site requests must not fail if collector sync fails.
    }
  }
  return catalog;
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
 *   GET  /__mosetta__/telemetry/query
 *   GET  /__mosetta__/telemetry/pipeline
 *   GET  /__mosetta__/telemetry/aggregate
 *   GET  /__mosetta__/telemetry/schema
 *   GET  /__mosetta__/telemetry/tail (SSE)
 *   POST /__mosetta__/telemetry/emit
 */
export async function handleHostTelemetry(
  request: Request,
  projectId: string,
  reader: ITelemetryReader | null | undefined,
  schemaOptions: ITelemetrySchemaOptions = {},
): Promise<Response> {
  if (!reader) return json(503, { error: { code: 'TELEMETRY_UNAVAILABLE' } });

  const url = new URL(request.url);
  const sub = url.pathname.slice(TELEMETRY_PATH.length) || '/query';
  const p = url.searchParams;

  if (sub === '/emit') {
    if (request.method !== 'POST') return json(405, { error: { code: 'METHOD_NOT_ALLOWED' } });
    if (!schemaOptions.sink) return json(503, { error: { code: 'TELEMETRY_UNAVAILABLE' } });
    let body: {
      name?: unknown;
      stage?: unknown;
      kind?: unknown;
      level?: unknown;
      route?: unknown;
      tileBrand?: unknown;
      tileName?: unknown;
      attrs?: unknown;
    };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return json(400, { error: { code: 'INVALID_JSON' } });
    }
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!name) return json(400, { error: { code: 'INVALID_EVENT', message: 'event name is required' } });
    const catalog = await syncProjectTelemetrySchema(projectId, reader, schemaOptions);
    const declared = catalog.events.find((ev) => ev.name === name);
    const rawAttrs = body.attrs && typeof body.attrs === 'object' && !Array.isArray(body.attrs)
      ? (body.attrs as Record<string, unknown>)
      : undefined;
    const attrs = declared ? validateEventAttrs(declared, rawAttrs).attrs : rawAttrs;
    const normalized = normalizeEvent(
      {
        name,
        kind: typeof body.kind === 'string' ? (body.kind as TTelemetryKind) : (declared?.kind ?? 'event'),
        level: typeof body.level === 'string' ? (body.level as TTelemetryLevel) : 'info',
        stage: typeof body.stage === 'string' ? (body.stage as TTelemetryStage) : (declared?.stage ?? 'client'),
        ...(attrs ? { attrs } : {}),
      },
      {
        projectId,
        traceId: newTraceId(),
        host: url.host,
        route: typeof body.route === 'string' ? body.route : '/workbench/telemetry',
        path: typeof body.route === 'string' ? body.route : '/workbench/telemetry',
        tile: {
          brand: typeof body.tileBrand === 'string' ? body.tileBrand : undefined,
          name: typeof body.tileName === 'string' ? body.tileName : undefined,
          side: 'component',
        },
      },
    );
    if (!normalized) return json(400, { error: { code: 'INVALID_EVENT' } });
    schemaOptions.sink.emit([normalized]);
    await schemaOptions.sink.flush?.();
    return json(202, { accepted: 1 });
  }

  if (request.method !== 'GET') return json(405, { error: { code: 'METHOD_NOT_ALLOWED' } });

  try {
    if (sub === '/schema') {
      const catalog = await syncProjectTelemetrySchema(projectId, reader, schemaOptions);
      return json(200, catalog);
    }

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
