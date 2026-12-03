// Local in-memory telemetry ingestion, query, pipeline, aggregate, and tail SSE routes for devServer.
import { parseReleaseManifest, parseStoreIndex, releaseManifestKeyOf, STORE_INDEX_KEY } from '@mosetta/core/catalog';
import { formatDistributionId, tileArtifactPath } from '@mosetta/core/naming';
import { TelemetrySanitizer, TraceIdGenerator } from '@mosetta/telemetry';
import type { ITelemetryAttrFilter, ITelemetryEvent, TTelemetryKind, TTelemetryLevel, TTelemetryStage } from '@mosetta/telemetry';
import {
  TelemetryQueryError,
  TelemetryQueryEvaluator,
  TelemetryQueryParser,
  TelemetryTimeRangeParser,
} from '@mosetta/telemetry/query';
import { TelemetrySchemaCatalog, TelemetrySchemaValidator } from '@mosetta/telemetry/schema';
import type { IDescriptorWithTelemetry, IProjectTelemetryCatalog } from '@mosetta/telemetry/schema';
import { telemetryOf } from './devServerRequestTrace';
import { diskGet } from './devServerStorage';
import {
  CORS,
  CURRENT,
  DEV_PROJECT,
  TELEMETRY_BEACON_PATH,
  TELEMETRY_PATH,
} from './devServerTypes';
import type { IDevEnv, IDevRuntimeState, IDevTelemetryState } from './devServerTypes';

interface IEmitEventBody {
  readonly name?: unknown;
  readonly stage?: unknown;
  readonly kind?: unknown;
  readonly level?: unknown;
  readonly route?: unknown;
  readonly tileBrand?: unknown;
  readonly tileName?: unknown;
  readonly attrs?: unknown;
}

const optionalParam = (params: URLSearchParams, key: string): string | undefined => params.get(key) || undefined;
const optionalString = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

function telemetryJson(status: number, body: unknown, noStore = true): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS,
      'content-type': 'application/json; charset=utf-8',
      ...(noStore ? { 'cache-control': 'no-store' } : {}),
    },
  });
}

function devAttrFiltersOf(params: URLSearchParams): ITelemetryAttrFilter[] {
  const filters: ITelemetryAttrFilter[] = [];
  for (const [k, v] of params.entries()) {
    if (!k.startsWith('attr.')) continue;
    const key = k.slice(5);
    if (!TelemetrySanitizer.isValidAttrKey(key) || !v) continue;
    filters.push({ key, value: v.slice(0, 256) });
    if (filters.length >= 8) break;
  }
  return filters;
}

async function loadDevTelemetryCatalog(env: IDevEnv, tel: IDevTelemetryState): Promise<IProjectTelemetryCatalog> {
  const descriptors: IDescriptorWithTelemetry[] = [];
  if (env.FILES) {
    try {
      const idxRes = await diskGet(env, `${CURRENT}/public/${STORE_INDEX_KEY}`);
      const index = idxRes.ok ? parseStoreIndex(await idxRes.json()) : (await idxRes.arrayBuffer(), null);
      if (index) {
        const manifests = await Promise.all(Object.entries(index.palettes).map(async ([pkg, entry]) => {
          const mRes = await diskGet(env, `${CURRENT}/public/${releaseManifestKeyOf(pkg, entry.latest)}`);
          if (!mRes.ok) {
            await mRes.arrayBuffer();
            return [];
          }
          return parseReleaseManifest<IDescriptorWithTelemetry & { id: string; hasTelemetryEvents?: boolean; hasPaletteTelemetryEvents?: boolean }>(await mRes.json())?.entities ?? [];
        }));
        await Promise.all(manifests.flat().map(async (entity) => {
          if (entity.hasTelemetryEvents !== true && entity.hasPaletteTelemetryEvents !== true) {
            if (entity.telemetryEvents || entity.paletteTelemetryEvents) descriptors.push(entity);
            return;
          }
          const jsonKey = entity.reference?.type === 'distribution' && entity.reference.namespace && entity.reference.version
            ? tileArtifactPath(formatDistributionId(entity.reference.namespace, entity.reference.version), 'json')
            : tileArtifactPath(entity.id ?? '', 'json');
          if (!jsonKey) return;
          const fullRes = await diskGet(env, `${CURRENT}/public/${jsonKey}`);
          if (!fullRes.ok) {
            await fullRes.arrayBuffer();
            return;
          }
          descriptors.push((await fullRes.json()) as IDescriptorWithTelemetry);
        }));
      }
    } catch {
      // fallback: missing or invalid index.json in dev still leaves host events available.
    }
  }
  const catalog = TelemetrySchemaCatalog.build(DEV_PROJECT, descriptors);
  const paletteEvents = catalog.groups
    .filter((g) => g.source === 'palette')
    .flatMap((g) => g.events);
  tel.ingest.setProjectSchema(DEV_PROJECT, paletteEvents, catalog.schemaHash);
  return catalog;
}

function extractAttrs(
  raw: unknown,
  declared: IProjectTelemetryCatalog['events'][number] | undefined,
): Record<string, unknown> | undefined {
  const rawAttrs = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : undefined;
  return declared ? TelemetrySchemaValidator.validateEventAttrs(declared, rawAttrs).attrs : rawAttrs;
}

function normalizeEmittedEvent(
  body: IEmitEventBody,
  url: URL,
  catalog: IProjectTelemetryCatalog,
): ITelemetryEvent | null {
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name) return null;
  const declared = catalog.events.find((ev) => ev.name === name);
  const attrs = extractAttrs(body.attrs, declared);
  const route = optionalString(body.route) ?? '/workbench/telemetry';
  return TelemetrySanitizer.normalizeEvent(
    {
      name,
      kind: (optionalString(body.kind) as TTelemetryKind | undefined) ?? declared?.kind ?? 'event',
      level: (optionalString(body.level) as TTelemetryLevel | undefined) ?? 'info',
      stage: (optionalString(body.stage) as TTelemetryStage | undefined) ?? declared?.stage ?? 'client',
      ...(attrs ? { attrs } : {}),
    },
    {
      projectId: DEV_PROJECT,
      traceId: TraceIdGenerator.newTraceId(),
      host: url.host,
      route,
      path: route,
      tile: {
        brand: optionalString(body.tileBrand),
        name: optionalString(body.tileName),
        side: 'component',
      },
    },
  );
}

async function handleTelemetryEmit(
  request: Request,
  url: URL,
  options: { readonly env: IDevEnv; readonly tel: IDevTelemetryState },
): Promise<Response> {
  if (request.method !== 'POST') return telemetryJson(405, { error: { code: 'METHOD_NOT_ALLOWED' } }, false);
  let body: IEmitEventBody;
  try {
    body = (await request.json()) as IEmitEventBody;
  } catch {
    // fallback: malformed JSON returns 400 INVALID_JSON.
    return telemetryJson(400, { error: { code: 'INVALID_JSON' } }, false);
  }
  const catalog = await loadDevTelemetryCatalog(options.env, options.tel);
  const normalized = normalizeEmittedEvent(body, url, catalog);
  if (!normalized) return telemetryJson(400, { error: { code: 'INVALID_EVENT' } }, false);
  await options.tel.store.writeBatch([normalized]);
  return telemetryJson(202, { accepted: 1 });
}

function handleTelemetryTail(request: Request, params: URLSearchParams, tel: IDevTelemetryState): Response {
  const rawQ = params.get('q') ?? '';
  let filterAst = null;
  if (rawQ.trim()) {
    const parsed = TelemetryQueryParser.parse(TelemetryTimeRangeParser.extractFilterPart(rawQ));
    if (!parsed.ok) throw new TelemetryQueryError(parsed.error, parsed.offset);
    filterAst = parsed.query.filter;
  }
  const encoder = new TextEncoder();
  let unsubscribe: (() => void) | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start: (controller) => {
      controller.enqueue(encoder.encode(': connected\n\n'));
      unsubscribe = tel.store.subscribe(DEV_PROJECT, (events) => {
        const matched = filterAst ? events.filter((ev) => TelemetryQueryEvaluator.evaluateFilter(filterAst, ev)) : events;
        if (matched.length === 0) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(matched)}\n\n`));
        } catch {
          // safe: SSE tail consumer disconnected.
          unsubscribe?.();
        }
      });
      request.signal.addEventListener('abort', () => {
        unsubscribe?.();
        try {
          controller.close();
        } catch {
          // safe: SSE controller already closed.
        }
      });
    },
    cancel: () => {
      unsubscribe?.();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { ...CORS, 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' },
  });
}

function buildStoreQueryInput(p: URLSearchParams): Parameters<IDevTelemetryState['store']['query']>[0] {
  const limitRaw = Number(p.get('limit') ?? '100');
  const offsetRaw = Number(p.get('offset') ?? '0');
  return {
    projectId: DEV_PROJECT,
    from: optionalParam(p, 'from'),
    to: optionalParam(p, 'to'),
    q: optionalParam(p, 'q'),
    traceId: optionalParam(p, 'traceId'),
    route: optionalParam(p, 'route'),
    name: optionalParam(p, 'name'),
    stage: optionalParam(p, 'stage') as TTelemetryStage | undefined,
    kind: optionalParam(p, 'kind') as TTelemetryKind | undefined,
    level: optionalParam(p, 'level') as TTelemetryLevel | undefined,
    tileName: optionalParam(p, 'tileName'),
    errorFingerprint: optionalParam(p, 'errorFingerprint'),
    search: optionalParam(p, 'search'),
    attrFilters: devAttrFiltersOf(p),
    limit: Number.isFinite(limitRaw) ? limitRaw : 100,
    offset: Number.isFinite(offsetRaw) ? offsetRaw : 0,
  };
}

async function dispatchTelemetryGet(
  sub: string,
  request: Request,
  options: { readonly params: URLSearchParams; readonly env: IDevEnv; readonly tel: IDevTelemetryState },
): Promise<Response | null> {
  const { params: p, env, tel } = options;
  if (sub === '/schema') return telemetryJson(200, await loadDevTelemetryCatalog(env, tel));
  if (sub === '/query' || sub === '' || sub === '/') {
    return telemetryJson(200, await tel.store.query(buildStoreQueryInput(p)));
  }
  if (sub === '/pipeline') {
    return telemetryJson(200, await tel.store.pipeline({
      projectId: DEV_PROJECT,
      from: optionalParam(p, 'from'),
      to: optionalParam(p, 'to'),
      q: optionalParam(p, 'q'),
      route: optionalParam(p, 'route'),
      attrFilters: devAttrFiltersOf(p),
    }));
  }
  if (sub === '/aggregate') {
    return telemetryJson(200, await tel.store.aggregate({
      projectId: DEV_PROJECT,
      from: optionalParam(p, 'from'),
      to: optionalParam(p, 'to'),
      q: p.get('q') ?? '',
    }));
  }
  if (sub === '/tail') return handleTelemetryTail(request, p, tel);
  return null;
}

export async function handleDevTelemetry(
  request: Request,
  url: URL,
  options: { readonly env: IDevEnv; readonly state: IDevRuntimeState; readonly reqPath: string },
): Promise<Response | null> {
  const { env, state, reqPath } = options;
  if (reqPath === TELEMETRY_BEACON_PATH && (request.method === 'POST' || request.method === 'OPTIONS')) {
    const tel = telemetryOf(state);
    if (request.method === 'POST') await loadDevTelemetryCatalog(env, tel);
    const res = await tel.ingest.handle(request);
    await tel.ingest.flush();
    return res;
  }
  if (reqPath !== TELEMETRY_PATH && !reqPath.startsWith(`${TELEMETRY_PATH}/`)) return null;
  const tel = telemetryOf(state);
  const sub = reqPath.slice(TELEMETRY_PATH.length) || '/query';
  if (sub === '/emit') return handleTelemetryEmit(request, url, { env, tel });
  if (request.method !== 'GET') return telemetryJson(405, { error: { code: 'METHOD_NOT_ALLOWED' } }, false);
  await tel.ingest.flush();
  try {
    const response = await dispatchTelemetryGet(sub, request, { params: url.searchParams, env, tel });
    return response ?? telemetryJson(404, { error: { code: 'NOT_FOUND' } }, false);
  } catch (err) {
    if (err instanceof TelemetryQueryError) {
      return telemetryJson(400, { error: { code: 'INVALID_QUERY', message: err.message, offset: err.offset } });
    }
    throw err;
  }
}
