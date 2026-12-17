import { TelemetrySanitizer } from './sanitize';
import { experimentAttrs } from './experiments';
import { TelemetryTokenService } from './token';
import type { IIngestTokenPayload, ITelemetryEvent, ITelemetryEventInput, ITelemetrySink } from './types';

import { BEACON_MAX_BYTES } from './beaconLimits';

export { BEACON_MAX_BYTES };
const BOT_UA = /(?:googlebot|bingbot|yandexbot|baiduspider|duckduckbot|slurp|facebookexternalhit|twitterbot|linkedinbot|semrushbot|ahrefsbot|mj12bot|dotbot|petalbot|bytespider|headlesschrome|playwright|puppeteer|curl\/|wget\/|python-requests|go-http-client)/i;
const MAX_BATCHES_PER_MINUTE = 180;
const MAX_VISITORS = 10_000;
const windows = new Map<string, { until: number; count: number }>();

interface IBeaconTarget {
  readonly projectId: string;
  readonly tokenSecret?: string;
  readonly sink?: ITelemetrySink;
}

// Best-effort per-process load shedding. Use the signed visitor hash, never a forwarded IP header.
function allowBatch(claims: IIngestTokenPayload): boolean {
  const key = JSON.stringify([claims.projectId, claims.visitorHash || claims.traceId]);
  const now = Date.now();
  const window = windows.get(key);
  if (window && window.until > now) return ++window.count <= MAX_BATCHES_PER_MINUTE;
  if (windows.size >= MAX_VISITORS) {
    const oldest = windows.keys().next().value;
    if (oldest !== undefined) windows.delete(oldest);
  }
  windows.delete(key);
  windows.set(key, { until: now + 60_000, count: 1 });
  return true;
}

function validEventField([field, raw]: [string, unknown]): boolean {
  if (field === 'attrs') return !!raw && typeof raw === 'object' && !Array.isArray(raw);
  if (field === 'durationMs' || field === 'statusCode') return Number.isFinite(raw);
  if (field === 'ts' && Number.isFinite(raw)) return true;
  return typeof raw === 'string';
}

function isEventInput(value: unknown): value is ITelemetryEventInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const event = value as Record<string, unknown>;
  return typeof event.name === 'string' && !!event.name.trim() && Object.entries(event).every(validEventField);
}

function parseBeacon(body: Uint8Array): { token: string; events: ITelemetryEventInput[] } | null {
  let input: { token?: unknown; events?: unknown };
  try {
    input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) as typeof input;
  } catch {
    // safe: invalid JSON or UTF-8 does not reach the sink.
    return null;
  }
  if (!Array.isArray(input?.events) || !input.events.length || input.events.length > 100) return null;
  const events: unknown[] = input.events;
  if (!events.every(isEventInput)) return null;
  return { token: typeof input.token === 'string' ? input.token : '', events };
}

async function deliverBatch(
  batch: ITelemetryEventInput[], claims: IIngestTokenPayload, { request, sink }: { request: Request; sink: ITelemetrySink },
): Promise<Response> {
  if (!/^[\x21-\x7e]{1,64}$/.test(claims.traceId)) return new Response(null, { status: 400 });
  if (!allowBatch(claims)) return new Response(null, { status: 429 });
  const events: ITelemetryEvent[] = [];
  const host = new URL(request.url).host;
  for (const raw of batch) {
    // The signed experiment claims override whatever the browser sent with an event.
    const event = TelemetrySanitizer.normalizeEvent({
      ...raw, projectId: claims.projectId, traceId: claims.traceId, visitorHash: claims.visitorHash, host,
      route: claims.route, pageId: claims.pageId, stage: 'client',
      attrs: { ...raw.attrs, ...experimentAttrs(claims) },
    });
    if (!event || (raw.kind !== undefined && raw.kind !== event.kind)
      || (raw.level !== undefined && raw.level !== event.level)) return new Response(null, { status: 400 });
    events.push(event);
  }
  const headers = { 'cache-control': 'no-store', 'X-Mosetta-Trace-Id': claims.traceId };
  if (BOT_UA.test(request.headers.get('user-agent') ?? '')) {
    return Response.json({ accepted: 0, dropped: 0 }, { status: 202, headers });
  }
  sink.emit(events);
  await sink.flush?.();
  return Response.json({ accepted: events.length }, { status: 202, headers });
}

/** Authenticate a bounded first-party batch. Browser input never determines tenant or trace. */
export async function acceptBeacon(request: Request, body: Uint8Array | null, target: IBeaconTarget): Promise<Response> {
  const { projectId, tokenSecret, sink } = target;
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
  if (!tokenSecret || !sink) return new Response(null, { status: 503 });
  const url = new URL(request.url);
  const origin = request.headers.get('origin');
  if (origin && origin !== url.origin) return new Response(null, { status: 403 });
  if (!body || body.byteLength > BEACON_MAX_BYTES) return new Response(null, { status: 413 });
  const input = parseBeacon(body);
  if (!input) return new Response(null, { status: 400 });
  const claims = await TelemetryTokenService.verifyIngestToken(input.token, tokenSecret);
  if (!claims || claims.projectId !== projectId) return new Response(null, { status: 403 });
  return deliverBatch(input.events, claims, { request, sink });
}
