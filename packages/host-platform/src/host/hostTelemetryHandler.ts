import { Errors } from '@mosetta/core';
import { TelemetrySanitizer, TRACE_ID_HEADER, TraceIdGenerator } from '@mosetta/telemetry';
import type { ITelemetryAttrFilter, ITelemetryEvent, TTelemetryKind, TTelemetryLevel, TTelemetryStage } from '@mosetta/telemetry';
import { TELEMETRY_MQL_GUIDE, TELEMETRY_QUERY_FIELDS, TELEMETRY_QUERY_RETENTION, TelemetryQueryError } from '@mosetta/telemetry/query';
import type { ITelemetryReader } from '@mosetta/telemetry/remote';
import { TelemetrySchemaValidator } from '@mosetta/telemetry/schema';
import { symbolicateEventsOnRead } from './hostSymbolication';
import { handleTelemetryQueryPost } from './hostTelemetryQuery';
import { syncProjectTelemetrySchema, TELEMETRY_PATH } from './hostTelemetry';
import type { ITelemetrySchemaOptions } from './hostTelemetry';
import { handleTelemetryManagement, handlesTelemetryManagement } from './telemetry/telemetryManagement';

interface IEmitPayload {
  readonly name?: unknown;
  readonly stage?: unknown;
  readonly kind?: unknown;
  readonly level?: unknown;
  readonly route?: unknown;
  readonly tileBrand?: unknown;
  readonly tileName?: unknown;
  readonly attrs?: unknown;
}

function json(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders },
  });
}

function parseAttrFilters(params: URLSearchParams): ITelemetryAttrFilter[] {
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

function optionalString(params: URLSearchParams, key: string): string | undefined {
  const value = params.get(key);
  return value ? value : undefined;
}

function buildQueryInput(projectId: string, params: URLSearchParams): Parameters<ITelemetryReader['query']>[0] {
  const limitRaw = Number(params.get('limit') ?? '100');
  const offsetRaw = Number(params.get('offset') ?? '0');
  const fields: Record<string, unknown> = {
    projectId,
    attrFilters: parseAttrFilters(params),
    limit: Number.isFinite(limitRaw) ? limitRaw : 100,
    offset: Number.isFinite(offsetRaw) ? offsetRaw : 0,
  };
  for (const key of ['from', 'to', 'q', 'traceId', 'route', 'name', 'stage', 'kind', 'level', 'tileName', 'errorFingerprint', 'search']) {
    const val = optionalString(params, key);
    if (val !== undefined) fields[key] = val;
  }
  return fields as unknown as Parameters<ITelemetryReader['query']>[0];
}

function buildPipelineInput(projectId: string, params: URLSearchParams): Parameters<ITelemetryReader['pipeline']>[0] {
  const from = optionalString(params, 'from');
  const to = optionalString(params, 'to');
  const q = optionalString(params, 'q');
  const route = optionalString(params, 'route');
  return {
    projectId,
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    ...(q ? { q } : {}),
    ...(route ? { route } : {}),
    attrFilters: parseAttrFilters(params),
  };
}

function stringOrFallback<T extends string>(value: unknown, fallback: T): T {
  return typeof value === 'string' ? (value as T) : fallback;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function normalizeEmitEvent(
  body: IEmitPayload,
  url: URL,
  context: {
    readonly projectId: string;
    readonly name: string;
    readonly traceId: string;
    readonly declared: ReturnType<Awaited<ReturnType<typeof syncProjectTelemetrySchema>>['events']['find']>;
  },
): ITelemetryEvent | null {
  const { projectId, name, traceId, declared } = context;
  const rawAttrs = body.attrs && typeof body.attrs === 'object' && !Array.isArray(body.attrs)
    ? (body.attrs as Record<string, unknown>)
    : undefined;
  const attrs = declared ? TelemetrySchemaValidator.validateEventAttrs(declared, rawAttrs).attrs : rawAttrs;
  const route = stringOrFallback(body.route, '/workbench/telemetry');
  return TelemetrySanitizer.normalizeEvent(
    {
      name,
      kind: stringOrFallback<TTelemetryKind>(body.kind, declared?.kind ?? 'event'),
      level: stringOrFallback<TTelemetryLevel>(body.level, 'info'),
      stage: stringOrFallback<TTelemetryStage>(body.stage, declared?.stage ?? 'client'),
      ...(attrs ? { attrs } : {}),
    },
    {
      projectId,
      traceId,
      host: url.host,
      route,
      path: route,
      tile: {
        brand: optionalText(body.tileBrand),
        name: optionalText(body.tileName),
        side: 'component',
      },
    },
  );
}

async function handleTelemetryEmit(
  request: Request,
  url: URL,
  context: { readonly projectId: string; readonly reader: ITelemetryReader; readonly schemaOptions: ITelemetrySchemaOptions },
): Promise<Response> {
  if (request.method !== 'POST') return json(405, { error: { code: 'METHOD_NOT_ALLOWED' } });
  const sink = context.schemaOptions.sink;
  if (!sink) return json(503, { error: { code: 'TELEMETRY_UNAVAILABLE' } });
  let body: IEmitPayload;
  try {
    body = (await request.json()) as IEmitPayload;
  } catch {
    // fallback: malformed JSON emit payload returns 400 INVALID_JSON
    return json(400, { error: { code: 'INVALID_JSON' } });
  }
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name) return json(400, { error: { code: 'INVALID_EVENT', message: 'event name is required' } });
  const traceId = request.headers.get(TRACE_ID_HEADER)?.trim() || TraceIdGenerator.newTraceId();
  const catalog = await syncProjectTelemetrySchema(context.projectId, context.reader, context.schemaOptions);
  const declared = catalog.events.find((ev) => ev.name === name);
  const normalized = normalizeEmitEvent(body, url, { projectId: context.projectId, name, traceId, declared });
  if (!normalized) return json(400, { error: { code: 'INVALID_EVENT' } });
  sink.emit([normalized]);
  await sink.flush?.();
  return json(202, { accepted: 1, traceId: normalized.traceId }, { [TRACE_ID_HEADER]: normalized.traceId });
}

async function dispatchTelemetryRead(
  sub: string,
  request: Request,
  context: {
    readonly projectId: string;
    readonly reader: ITelemetryReader;
    readonly params: URLSearchParams;
    readonly schemaOptions: ITelemetrySchemaOptions;
  },
): Promise<Response> {
  const { projectId, reader, params, schemaOptions } = context;
  if (sub === '/schema') {
    const catalog = await syncProjectTelemetrySchema(projectId, reader, schemaOptions);
    return json(200, { ...catalog, fields: TELEMETRY_QUERY_FIELDS, retention: TELEMETRY_QUERY_RETENTION, mql: TELEMETRY_MQL_GUIDE });
  }
  if (sub === '/query' || sub === '' || sub === '/') {
    const result = await reader.query(buildQueryInput(projectId, params));
    const wantSymbolicate = params.get('symbolicate') !== '0';
    if (!wantSymbolicate || result.events.length === 0) return json(200, result);
    const events = await symbolicateEventsOnRead({
      events: result.events,
      projectId,
      providers: schemaOptions.providers,
      fetchImpl: schemaOptions.fetchImpl,
      canReadCode: Boolean(schemaOptions.canReadCode),
      reader,
    });
    return json(200, { ...result, events });
  }
  if (sub === '/pipeline') {
    return json(200, await reader.pipeline(buildPipelineInput(projectId, params)));
  }
  if (sub === '/aggregate') {
    const from = optionalString(params, 'from');
    const to = optionalString(params, 'to');
    return json(200, await reader.aggregate({
      projectId,
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      q: params.get('q') ?? '',
    }));
  }
  if (sub === '/tail') {
    if (!reader.tail) return json(501, { error: { code: 'TELEMETRY_TAIL_UNSUPPORTED' } });
    return await reader.tail(projectId, request.signal, params.get('q') ?? undefined);
  }
  return json(404, { error: { code: 'NOT_FOUND' } });
}

/**
 * Serves editor-only project telemetry routes:
 *   GET, POST /__mosetta__/telemetry/query
 *   GET  /__mosetta__/telemetry/pipeline
 *   GET  /__mosetta__/telemetry/aggregate
 *   GET  /__mosetta__/telemetry/schema
 *   GET  /__mosetta__/telemetry/tail (SSE)
 *   POST /__mosetta__/telemetry/emit
 */
export async function handleHostTelemetry(
  ...args: [
    request: Request,
    projectId: string,
    reader: ITelemetryReader | null | undefined,
    schemaOptions?: ITelemetrySchemaOptions,
  ]
): Promise<Response> {
  const [request, projectId, reader, schemaOptions = {}] = args;
  if (!reader) return json(503, { error: { code: 'TELEMETRY_UNAVAILABLE' } });

  const url = new URL(request.url);
  const sub = url.pathname.slice(TELEMETRY_PATH.length) || '/query';
  if (sub === '/emit') {
    return handleTelemetryEmit(request, url, { projectId, reader, schemaOptions });
  }
  try {
    if (sub === '/query' && request.method === 'POST') {
      return await handleTelemetryQueryPost(request, { projectId, reader, schemaOptions });
    }
    if (handlesTelemetryManagement(sub)) {
      return await handleTelemetryManagement(sub, request, {
        projectId, reader, stores: schemaOptions.management, canManage: Boolean(schemaOptions.canManage),
      });
    }
    if (request.method !== 'GET') return json(405, { error: { code: 'METHOD_NOT_ALLOWED' } });
    return await dispatchTelemetryRead(sub, request, { projectId, reader, params: url.searchParams, schemaOptions });
  } catch (caught) {
    if (caught instanceof TelemetryQueryError) {
      return json(400, {
        error: { code: 'INVALID_QUERY', message: caught.message, offset: caught.offset },
      });
    }
    const err = Errors.toError(caught);
    return json(502, {
      error: {
        code: 'TELEMETRY_BACKEND_ERROR',
        message: request.method === 'GET' && caught instanceof Error ? err.message.slice(0, 200) : 'Telemetry query failed',
      },
    });
  }
}
