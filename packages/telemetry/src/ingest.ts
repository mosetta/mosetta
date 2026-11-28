import {
  TelemetryQueryError,
  evaluateFilter,
  extractFilterPart,
  parseTelemetryQuery,
} from './query';
import { isValidAttrKey, normalizeEvent } from './sanitize';
import { serializeTelemetryEvents, validateEventAttrs } from './schema';
import type { ITelemetryEventSchema } from './schema';
import { dailyVisitorHash, verifyIngestToken } from './token';
import type {
  IAggregateQuery,
  IPipelineQuery,
  ITelemetryAttrFilter,
  ITelemetryBatchRequest,
  ITelemetryEvent,
  ITelemetryQuery,
  ITelemetryStore,
  TTelemetryKind,
  TTelemetryLevel,
  TTelemetryListener,
  TTelemetryStage,
} from './types';

export const INGEST_SECRET_HEADER = 'x-mosetta-ingest-secret';

const BOT_UA_RE = /(?:googlebot|bingbot|yandexbot|baiduspider|duckduckbot|slurp|facebookexternalhit|twitterbot|linkedinbot|semrushbot|ahrefsbot|mj12bot|dotbot|petalbot|bytespider|headlesschrome|playwright|puppeteer|curl\/|wget\/|python-requests|go-http-client)/i;

const MAX_BROWSER_BODY_BYTES = 32 * 1024;
const MAX_SERVER_BODY_BYTES = 512 * 1024;
const MAX_BROWSER_EVENTS_PER_BATCH = 64;
const MAX_SERVER_EVENTS_PER_BATCH = 2000;

export interface ITelemetryIngestOptions {
  readonly store: ITelemetryStore;
  /** Shared secret for verifying browser HMAC ingest tokens and server/host admin calls. */
  readonly secret: string;
  /** Flush interval in milliseconds (default 1500). Set 0 to disable background timer. */
  readonly flushIntervalMs?: number;
  /** Flush immediately when buffer reaches this size (default 500). */
  readonly flushBatchSize?: number;
  /** Hard RAM cap; incoming events are dropped once full (default 20000). */
  readonly maxBufferSize?: number;
  /** Browser requests allowed per IP per minute (default 180). */
  readonly browserRateLimitPerMin?: number;
  /** Optional bot user-agent filtering on /v1/e (default true). */
  readonly filterBots?: boolean;
  /** Allowed CORS origin for cross-origin browser beacons (default '*'). */
  readonly corsOrigin?: string;
}

interface IRateWindow {
  count: number;
  resetAt: number;
}

function jsonResponse(status: number, body: unknown, corsOrigin?: string): Response {
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  };
  if (corsOrigin) {
    headers['access-control-allow-origin'] = corsOrigin;
    headers['access-control-allow-methods'] = 'POST, OPTIONS';
    headers['access-control-allow-headers'] = 'content-type';
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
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

function queryFromUrl(url: URL): ITelemetryQuery {
  const p = url.searchParams;
  const limitRaw = Number(p.get('limit') ?? '100');
  const offsetRaw = Number(p.get('offset') ?? '0');
  return {
    projectId: p.get('projectId') ?? '',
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
  };
}

function pipelineQueryFromUrl(url: URL): IPipelineQuery {
  const p = url.searchParams;
  return {
    projectId: p.get('projectId') ?? '',
    ...(p.get('from') ? { from: p.get('from')! } : {}),
    ...(p.get('to') ? { to: p.get('to')! } : {}),
    ...(p.get('q') ? { q: p.get('q')! } : {}),
    ...(p.get('route') ? { route: p.get('route')! } : {}),
    attrFilters: parseAttrFilters(p),
  };
}

function aggregateQueryFromUrl(url: URL): IAggregateQuery {
  const p = url.searchParams;
  return {
    projectId: p.get('projectId') ?? '',
    ...(p.get('from') ? { from: p.get('from')! } : {}),
    ...(p.get('to') ? { to: p.get('to')! } : {}),
    q: p.get('q') ?? '',
  };
}

function clientIpOf(request: Request): string {
  const cf = request.headers.get('cf-connecting-ip');
  if (cf) return cf.trim();
  const real = request.headers.get('x-real-ip');
  if (real) return real.trim();
  const xff = request.headers.get('x-forwarded-for');
  if (xff) return xff.split(',')[0]?.trim() ?? 'unknown';
  return 'unknown';
}

/**
 * Lightweight telemetry ingest gateway. Accepts browser beacons (/v1/e) via HMAC tokens,
 * server envelopes (/v1/server) via shared secret, buffers in RAM with drop-on-overload,
 * flushes batches to ClickHouse (or MemoryTelemetryStore), and serves /v1/query, /v1/pipeline, /v1/tail.
 */
export class TelemetryIngestService {
  private readonly store: ITelemetryStore;

  private readonly secret: string;

  private readonly flushBatchSize: number;

  private readonly maxBufferSize: number;

  private readonly browserRateLimitPerMin: number;

  private readonly filterBots: boolean;

  private readonly corsOrigin: string;

  private readonly buffer: ITelemetryEvent[] = [];

  private readonly rateWindows = new Map<string, IRateWindow>();

  private readonly liveListeners = new Map<string, Set<TTelemetryListener>>();

  private readonly projectSchemas = new Map<string, { readonly hash: string; readonly byName: Map<string, ITelemetryEventSchema> }>();

  private timer: ReturnType<typeof setInterval> | null = null;

  private flushing = false;

  private acceptedTotal = 0;

  private droppedTotal = 0;

  private flushedTotal = 0;

  private flushErrors = 0;

  constructor(options: ITelemetryIngestOptions) {
    this.store = options.store;
    this.secret = options.secret;
    this.flushBatchSize = Math.max(1, options.flushBatchSize ?? 500);
    this.maxBufferSize = Math.max(1, options.maxBufferSize ?? 20_000);
    this.browserRateLimitPerMin = Math.max(10, options.browserRateLimitPerMin ?? 180);
    this.filterBots = options.filterBots ?? true;
    this.corsOrigin = options.corsOrigin ?? '*';

    const interval = options.flushIntervalMs ?? 1500;
    if (interval > 0) {
      this.timer = setInterval(() => {
        void this.flush();
      }, interval);
      (this.timer as unknown as { unref?(): void }).unref?.();
    }
  }

  get stats(): {
    readonly buffered: number;
    readonly accepted: number;
    readonly dropped: number;
    readonly flushed: number;
    readonly flushErrors: number;
  } {
    return {
      buffered: this.buffer.length,
      accepted: this.acceptedTotal,
      dropped: this.droppedTotal,
      flushed: this.flushedTotal,
      flushErrors: this.flushErrors,
    };
  }

  private checkRateLimit(key: string, nowMs: number): boolean {
    let win = this.rateWindows.get(key);
    if (!win || win.resetAt <= nowMs) {
      win = { count: 0, resetAt: nowMs + 60_000 };
      this.rateWindows.set(key, win);
      if (this.rateWindows.size > 10_000) this.rateWindows.clear();
    }
    win.count++;
    return win.count <= this.browserRateLimitPerMin;
  }

  private isServerAuthorized(request: Request): boolean {
    const provided = request.headers.get(INGEST_SECRET_HEADER) ?? '';
    return constantTimeEqual(provided, this.secret);
  }

  /** Register or update a project's declared palette event schemas in RAM for soft-strict validation. */
  setProjectSchema(projectId: string, events: readonly ITelemetryEventSchema[], hash = ''): void {
    if (!projectId) return;
    const clean = serializeTelemetryEvents(events);
    const byName = new Map<string, ITelemetryEventSchema>();
    for (const ev of clean) byName.set(ev.name, ev);
    this.projectSchemas.set(projectId, { hash, byName });
  }

  private applyProjectSchema(ev: ITelemetryEvent): ITelemetryEvent {
    const entry = this.projectSchemas.get(ev.projectId);
    const schema = entry?.byName.get(ev.name);
    if (!schema) return ev; // Soft-strict: undeclared events (older tabs / drafts / host events) pass through
    const validated = validateEventAttrs(schema, ev.attrs);
    return { ...ev, attrs: validated.attrs };
  }

  private enqueue(events: readonly ITelemetryEvent[]): { readonly accepted: number; readonly dropped: number } {
    let accepted = 0;
    let dropped = 0;
    const byProject = new Map<string, ITelemetryEvent[]>();

    for (const ev of events) {
      if (this.buffer.length >= this.maxBufferSize) {
        dropped++;
        this.droppedTotal++;
        continue;
      }
      this.buffer.push(ev);
      accepted++;
      this.acceptedTotal++;

      const list = byProject.get(ev.projectId);
      if (list) list.push(ev);
      else byProject.set(ev.projectId, [ev]);
    }

    for (const [projectId, projectEvents] of byProject) {
      const subs = this.liveListeners.get(projectId);
      if (subs) {
        for (const fn of subs) fn(projectEvents);
      }
    }

    if (this.buffer.length >= this.flushBatchSize) {
      void this.flush();
    }
    return { accepted, dropped };
  }

  /** Flush buffered events to the underlying store in batches; drops on persistent overload. */
  async flush(): Promise<number> {
    if (this.flushing || this.buffer.length === 0) return 0;
    this.flushing = true;
    let written = 0;
    try {
      while (this.buffer.length > 0) {
        const batch = this.buffer.splice(0, this.flushBatchSize);
        try {
          await this.store.writeBatch(batch);
          written += batch.length;
          this.flushedTotal += batch.length;
        } catch (err) {
          this.flushErrors++;
          if (this.flushErrors <= 5 || this.flushErrors % 20 === 0) {
            console.error('[mosetta telemetry-ingest] flush failed:', err instanceof Error ? err.message : String(err));
          }
          // Re-queue only if there is comfortable room; otherwise drop-on-overload protects RAM.
          if (this.buffer.length + batch.length <= Math.floor(this.maxBufferSize * 0.75)) {
            this.buffer.unshift(...batch);
          } else {
            this.droppedTotal += batch.length;
          }
          break;
        }
      }
    } finally {
      this.flushing = false;
    }
    return written;
  }

  /** Subscribe to live events for a project (used by SSE /v1/tail). */
  subscribe(projectId: string, listener: TTelemetryListener): () => void {
    let set = this.liveListeners.get(projectId);
    if (!set) {
      set = new Set();
      this.liveListeners.set(projectId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.liveListeners.delete(projectId);
    };
  }

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (request.method === 'OPTIONS' && (pathname === '/v1/e' || pathname === '/__mosetta__/t')) {
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': this.corsOrigin,
          'access-control-allow-methods': 'POST, OPTIONS',
          'access-control-allow-headers': 'content-type',
          'access-control-max-age': '86400',
        },
      });
    }

    if (request.method === 'GET' && (pathname === '/v1/health' || pathname === '/health')) {
      return jsonResponse(200, { ok: true, ...this.stats });
    }

    if (request.method === 'POST' && (pathname === '/v1/e' || pathname === '/__mosetta__/t')) {
      return await this.handleBrowserIngest(request);
    }

    if (request.method === 'POST' && pathname === '/v1/server') {
      return await this.handleServerIngest(request);
    }

    if ((request.method === 'PUT' || request.method === 'POST') && pathname === '/v1/schema') {
      return await this.handleSchemaSync(request);
    }

    if (request.method === 'GET' && pathname === '/v1/query') {
      if (!this.isServerAuthorized(request)) return jsonResponse(401, { error: 'UNAUTHORIZED' });
      try {
        await this.flush();
        const result = await this.store.query(queryFromUrl(url));
        return jsonResponse(200, result);
      } catch (err) {
        if (err instanceof TelemetryQueryError) {
          return jsonResponse(400, { error: { code: 'INVALID_QUERY', message: err.message, offset: err.offset } });
        }
        throw err;
      }
    }

    if (request.method === 'GET' && pathname === '/v1/pipeline') {
      if (!this.isServerAuthorized(request)) return jsonResponse(401, { error: 'UNAUTHORIZED' });
      try {
        await this.flush();
        const result = await this.store.pipeline(pipelineQueryFromUrl(url));
        return jsonResponse(200, result);
      } catch (err) {
        if (err instanceof TelemetryQueryError) {
          return jsonResponse(400, { error: { code: 'INVALID_QUERY', message: err.message, offset: err.offset } });
        }
        throw err;
      }
    }

    if (request.method === 'GET' && pathname === '/v1/aggregate') {
      if (!this.isServerAuthorized(request)) return jsonResponse(401, { error: 'UNAUTHORIZED' });
      try {
        await this.flush();
        const result = await this.store.aggregate(aggregateQueryFromUrl(url));
        return jsonResponse(200, result);
      } catch (err) {
        if (err instanceof TelemetryQueryError) {
          return jsonResponse(400, { error: { code: 'INVALID_QUERY', message: err.message, offset: err.offset } });
        }
        throw err;
      }
    }

    if (request.method === 'GET' && pathname === '/v1/tail') {
      if (!this.isServerAuthorized(request)) return jsonResponse(401, { error: 'UNAUTHORIZED' });
      return this.handleTail(url, request.signal);
    }

    return jsonResponse(404, { error: 'NOT_FOUND' });
  }

  private async handleBrowserIngest(request: Request): Promise<Response> {
    const ua = request.headers.get('user-agent') ?? '';
    if (this.filterBots && ua && BOT_UA_RE.test(ua)) {
      return jsonResponse(202, { accepted: 0, dropped: 0 }, this.corsOrigin);
    }

    const ip = clientIpOf(request);
    if (!this.checkRateLimit(`ip:${ip}`, Date.now())) {
      return jsonResponse(429, { error: 'RATE_LIMITED' }, this.corsOrigin);
    }

    const rawText = await request.text();
    if (rawText.length === 0 || rawText.length > MAX_BROWSER_BODY_BYTES) {
      return jsonResponse(413, { error: 'PAYLOAD_TOO_LARGE' }, this.corsOrigin);
    }

    let parsed: Partial<ITelemetryBatchRequest>;
    try {
      parsed = JSON.parse(rawText) as Partial<ITelemetryBatchRequest>;
    } catch {
      return jsonResponse(400, { error: 'INVALID_JSON' }, this.corsOrigin);
    }

    const token = typeof parsed.token === 'string' ? parsed.token : '';
    const claims = await verifyIngestToken(token, this.secret);
    if (!claims) {
      return jsonResponse(401, { error: 'INVALID_TOKEN' }, this.corsOrigin);
    }

    if (!Array.isArray(parsed.events) || parsed.events.length === 0) {
      return jsonResponse(202, { accepted: 0, dropped: 0 }, this.corsOrigin);
    }

    const visitorHash = claims.visitorHash || await dailyVisitorHash(this.secret, claims.projectId, ip, ua);
    const slice = parsed.events.slice(0, MAX_BROWSER_EVENTS_PER_BATCH);
    const now = Date.now();
    const normalized: ITelemetryEvent[] = [];

    for (const rawItem of slice) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const item = rawItem as Partial<ITelemetryBatchRequest['events'][number]>;
      // Enforce projectId, traceId, and visitorHash from the signed token — never trust browser spoofing.
      const ev = normalizeEvent(
        {
          ...item,
          name: typeof item.name === 'string' ? item.name : '',
          projectId: claims.projectId,
          traceId: claims.traceId,
          visitorHash,
          stage: 'client',
          route: typeof item.route === 'string' && item.route ? item.route : (claims.route ?? ''),
          pageId: typeof item.pageId === 'string' && item.pageId ? item.pageId : (claims.pageId ?? ''),
        },
        {
          projectId: claims.projectId,
          traceId: claims.traceId,
          visitorHash,
          route: claims.route,
          pageId: claims.pageId,
          stage: 'client',
        },
        now,
      );
      if (ev) normalized.push(this.applyProjectSchema(ev));
    }

    const result = this.enqueue(normalized);
    return jsonResponse(202, result, this.corsOrigin);
  }

  private async handleSchemaSync(request: Request): Promise<Response> {
    if (!this.isServerAuthorized(request)) {
      return jsonResponse(401, { error: 'UNAUTHORIZED' });
    }
    const rawText = await request.text();
    if (rawText.length === 0 || rawText.length > 256 * 1024) {
      return jsonResponse(413, { error: 'PAYLOAD_TOO_LARGE' });
    }
    let body: { readonly projectId?: unknown; readonly schemaHash?: unknown; readonly events?: unknown };
    try {
      body = JSON.parse(rawText) as { readonly projectId?: unknown; readonly schemaHash?: unknown; readonly events?: unknown };
    } catch {
      return jsonResponse(400, { error: 'INVALID_JSON' });
    }
    const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
    if (!projectId) return jsonResponse(400, { error: 'MISSING_PROJECT_ID' });
    const events = serializeTelemetryEvents(body.events);
    const hash = typeof body.schemaHash === 'string' ? body.schemaHash : '';
    this.setProjectSchema(projectId, events, hash);
    return jsonResponse(200, { ok: true, projectId, events: events.length });
  }

  private async handleServerIngest(request: Request): Promise<Response> {
    if (!this.isServerAuthorized(request)) {
      return jsonResponse(401, { error: 'UNAUTHORIZED' });
    }
    const rawText = await request.text();
    if (rawText.length === 0 || rawText.length > MAX_SERVER_BODY_BYTES) {
      return jsonResponse(413, { error: 'PAYLOAD_TOO_LARGE' });
    }
    let parsed: { readonly events?: unknown };
    try {
      parsed = JSON.parse(rawText) as { readonly events?: unknown };
    } catch {
      return jsonResponse(400, { error: 'INVALID_JSON' });
    }
    if (!Array.isArray(parsed.events) || parsed.events.length === 0) {
      return jsonResponse(202, { accepted: 0, dropped: 0 });
    }
    const now = Date.now();
    const slice = parsed.events.slice(0, MAX_SERVER_EVENTS_PER_BATCH);
    const normalized: ITelemetryEvent[] = [];
    for (const item of slice) {
      if (!item || typeof item !== 'object') continue;
      const ev = normalizeEvent(item as ITelemetryBatchRequest['events'][number], {}, now);
      if (ev && ev.projectId) normalized.push(this.applyProjectSchema(ev));
    }
    const result = this.enqueue(normalized);
    return jsonResponse(202, result);
  }

  private handleTail(url: URL, signal: AbortSignal): Response {
    const projectId = url.searchParams.get('projectId') ?? '';
    if (!projectId) return jsonResponse(400, { error: 'MISSING_PROJECT_ID' });
    const rawQ = url.searchParams.get('q') ?? '';
    let filterAst = null;
    if (rawQ.trim()) {
      const parsed = parseTelemetryQuery(extractFilterPart(rawQ));
      if (!parsed.ok) {
        return jsonResponse(400, { error: { code: 'INVALID_QUERY', message: parsed.error, offset: parsed.offset } });
      }
      filterAst = parsed.query.filter;
    }
    const encoder = new TextEncoder();
    let unsubscribe: (() => void) | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;

    const cleanup = (): void => {
      unsubscribe?.();
      unsubscribe = null;
      if (heartbeat !== null) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(encoder.encode(': connected\n\n'));
        unsubscribe = this.subscribe(projectId, (events) => {
          const matched = filterAst ? events.filter((ev) => evaluateFilter(filterAst, ev)) : events;
          if (matched.length === 0) return;
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(matched)}\n\n`));
          } catch {
            cleanup();
          }
        });
        heartbeat = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(': ping\n\n'));
          } catch {
            cleanup();
          }
        }, 15_000);
        signal.addEventListener('abort', () => {
          cleanup();
          try {
            controller.close();
          } catch {
            // already closed
          }
        });
      },
      cancel: () => {
        cleanup();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      },
    });
  }

  async close(): Promise<void> {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flush();
    await this.store.close?.();
  }
}
