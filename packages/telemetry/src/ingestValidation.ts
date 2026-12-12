import { AppError, Errors } from '@mosetta/core';
import { ErrorGate } from '@mosetta/core/internal';
import { TelemetryIngestError, TelemetryQueryError } from './errors';
import { TelemetrySanitizer } from './sanitize';
import type {
  IAggregateQuery,
  IPipelineQuery,
  ITelemetryAttrFilter,
  ITelemetryQuery,
} from './types';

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

function buildCorsHeaders(corsOrigin?: string): Record<string, string> {
  if (!corsOrigin) return {};
  return {
    'access-control-allow-origin': corsOrigin,
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
  };
}

function optionalParam(params: URLSearchParams, key: string): string | undefined {
  const value = params.get(key);
  return value ? value : undefined;
}

/** Parses telemetry HTTP request URLs/bodies and formats consistent JSON / ErrorGate responses. */
export class TelemetryIngestParser {
  static jsonResponse(status: number, body: unknown, corsOrigin?: string): Response {
    const headers: Record<string, string> = {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...buildCorsHeaders(corsOrigin),
    };
    return new Response(JSON.stringify(body), { status, headers });
  }

  static corsPreflightResponse(corsOrigin: string): Response {
    return new Response(null, {
      status: 204,
      headers: {
        ...buildCorsHeaders(corsOrigin),
        'access-control-max-age': '86400',
      },
    });
  }

  static errorResponse(caught: unknown, corsOrigin?: string): Response {
    if (AppError.isAppError<TelemetryQueryError>(caught, 'INVALID_QUERY')) {
      return TelemetryIngestParser.jsonResponse(
        400,
        { error: { code: 'INVALID_QUERY', message: caught.message, offset: caught.offset } },
        corsOrigin,
      );
    }
    if (caught instanceof TelemetryIngestError) {
      const normalized = ErrorGate.normalize(caught);
      return TelemetryIngestParser.jsonResponse(
        normalized.payload.status,
        { error: normalized.payload.code },
        corsOrigin,
      );
    }
    return ErrorGate.toJsonResponse(caught, {
      headers: {
        'cache-control': 'no-store',
        ...buildCorsHeaders(corsOrigin),
      },
    });
  }

  static async readJsonBody<T>(request: Request, maxBytes: number): Promise<T> {
    const rawText = await request.text();
    if (rawText.length === 0 || rawText.length > maxBytes) {
      throw TelemetryIngestError.payloadTooLarge();
    }
    try {
      return JSON.parse(rawText) as T;
    } catch (caught) {
      throw TelemetryIngestError.invalidJson(Errors.toError(caught));
    }
  }

  static queryFromUrl(url: URL): ITelemetryQuery {
    const p = url.searchParams;
    const limitRaw = Number(p.get('limit') ?? '100');
    const offsetRaw = Number(p.get('offset') ?? '0');
    const optionalEntries: Partial<ITelemetryQuery> = {};
    const fields: Array<[keyof ITelemetryQuery, string | undefined]> = [
      ['from', optionalParam(p, 'from')],
      ['to', optionalParam(p, 'to')],
      ['q', optionalParam(p, 'q')],
      ['traceId', optionalParam(p, 'traceId')],
      ['route', optionalParam(p, 'route')],
      ['name', optionalParam(p, 'name')],
      ['stage', optionalParam(p, 'stage')],
      ['kind', optionalParam(p, 'kind')],
      ['level', optionalParam(p, 'level')],
      ['tileName', optionalParam(p, 'tileName')],
      ['errorFingerprint', optionalParam(p, 'errorFingerprint')],
      ['search', optionalParam(p, 'search')],
    ];
    for (const [k, v] of fields) {
      if (v !== undefined) {
        (optionalEntries as Record<string, unknown>)[k] = v;
      }
    }
    return {
      projectId: p.get('projectId') ?? '',
      ...optionalEntries,
      attrFilters: parseAttrFilters(p),
      limit: Number.isFinite(limitRaw) ? limitRaw : 100,
      offset: Number.isFinite(offsetRaw) ? offsetRaw : 0,
    };
  }

  static pipelineQueryFromUrl(url: URL): IPipelineQuery {
    const p = url.searchParams;
    const from = optionalParam(p, 'from');
    const to = optionalParam(p, 'to');
    const q = optionalParam(p, 'q');
    const route = optionalParam(p, 'route');
    return {
      projectId: p.get('projectId') ?? '',
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      ...(q ? { q } : {}),
      ...(route ? { route } : {}),
      attrFilters: parseAttrFilters(p),
    };
  }

  static aggregateQueryFromUrl(url: URL): IAggregateQuery {
    const p = url.searchParams;
    const from = optionalParam(p, 'from');
    const to = optionalParam(p, 'to');
    return {
      projectId: p.get('projectId') ?? '',
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      q: p.get('q') ?? '',
    };
  }
}
