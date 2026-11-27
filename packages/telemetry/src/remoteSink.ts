import { INGEST_SECRET_HEADER } from './ingest';
import type {
  IPipelineQuery,
  IPipelineResult,
  ITelemetryEvent,
  ITelemetryQuery,
  ITelemetryQueryResult,
  ITelemetrySink,
} from './types';

export interface IHttpTelemetrySinkOptions {
  readonly ingestUrl: string;
  readonly secret: string;
  readonly fetchImpl?: typeof fetch;
  /** Flush interval in ms (set 0 for per-request waitUntil flushing on stateless edge workers). */
  readonly flushIntervalMs?: number;
  readonly maxBatchSize?: number;
  readonly maxBufferSize?: number;
}

/**
 * Buffered fire-and-forget sink that ships server RequestTrace envelopes to telemetry-ingest (/v1/server).
 * On VPS (long-lived process) set flushIntervalMs ~ 1500ms; on stateless edge workers call flush() in waitUntil.
 */
export class HttpTelemetrySink implements ITelemetrySink {
  private readonly endpoint: string;

  private readonly secret: string;

  private readonly fetchImpl: typeof fetch;

  private readonly maxBatchSize: number;

  private readonly maxBufferSize: number;

  private readonly buffer: ITelemetryEvent[] = [];

  private timer: ReturnType<typeof setInterval> | null = null;

  private flushing = false;

  private droppedCount = 0;

  constructor(options: IHttpTelemetrySinkOptions) {
    const base = options.ingestUrl.replace(/\/+$/, '');
    this.endpoint = base.endsWith('/v1/server') ? base : `${base}/v1/server`;
    this.secret = options.secret;
    this.fetchImpl = (options.fetchImpl ?? fetch).bind(globalThis);
    this.maxBatchSize = Math.max(1, options.maxBatchSize ?? 300);
    this.maxBufferSize = Math.max(this.maxBatchSize, options.maxBufferSize ?? 5000);

    const interval = options.flushIntervalMs ?? 0;
    if (interval > 0) {
      this.timer = setInterval(() => {
        void this.flush();
      }, interval);
      (this.timer as unknown as { unref?(): void }).unref?.();
    }
  }

  get pending(): number {
    return this.buffer.length;
  }

  get dropped(): number {
    return this.droppedCount;
  }

  emit(events: readonly ITelemetryEvent[]): void {
    for (const ev of events) {
      if (this.buffer.length >= this.maxBufferSize) {
        this.droppedCount++;
        continue;
      }
      this.buffer.push(ev);
    }
    if (this.buffer.length >= this.maxBatchSize) {
      void this.flush();
    }
  }

  async flush(): Promise<void> {
    if (this.flushing || this.buffer.length === 0) return;
    this.flushing = true;
    try {
      while (this.buffer.length > 0) {
        const batch = this.buffer.splice(0, this.maxBatchSize);
        try {
          const res = await this.fetchImpl(this.endpoint, {
            method: 'POST',
            headers: {
              'content-type': 'application/json; charset=utf-8',
              [INGEST_SECRET_HEADER]: this.secret,
            },
            body: JSON.stringify({ events: batch }),
          });
          if (!res.ok) this.droppedCount += batch.length;
        } catch {
          this.droppedCount += batch.length;
          break;
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  close(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export interface ITelemetryReader {
  query(q: ITelemetryQuery): Promise<ITelemetryQueryResult>;
  pipeline(q: IPipelineQuery): Promise<IPipelineResult>;
  tail?(projectId: string, signal?: AbortSignal): Promise<Response>;
}

function appendQueryParams(url: URL, q: ITelemetryQuery): void {
  url.searchParams.set('projectId', q.projectId);
  if (q.from) url.searchParams.set('from', q.from);
  if (q.to) url.searchParams.set('to', q.to);
  if (q.traceId) url.searchParams.set('traceId', q.traceId);
  if (q.route) url.searchParams.set('route', q.route);
  if (q.name) url.searchParams.set('name', q.name);
  if (q.stage) url.searchParams.set('stage', q.stage);
  if (q.kind) url.searchParams.set('kind', q.kind);
  if (q.level) url.searchParams.set('level', q.level);
  if (q.tileName) url.searchParams.set('tileName', q.tileName);
  if (q.errorFingerprint) url.searchParams.set('errorFingerprint', q.errorFingerprint);
  if (q.search) url.searchParams.set('search', q.search);
  if (q.limit !== undefined) url.searchParams.set('limit', String(q.limit));
  if (q.offset !== undefined) url.searchParams.set('offset', String(q.offset));
  for (const f of q.attrFilters ?? []) {
    url.searchParams.set(`attr.${f.key}`, f.value);
  }
}

/** HTTP client used by project hosts to read telemetry queries, pipeline graphs, and live tail from telemetry-ingest. */
export class HttpTelemetryReader implements ITelemetryReader {
  private readonly baseUrl: string;

  private readonly secret: string;

  private readonly fetchImpl: typeof fetch;

  constructor(options: { readonly ingestUrl: string; readonly secret: string; readonly fetchImpl?: typeof fetch }) {
    this.baseUrl = options.ingestUrl.replace(/\/+$/, '');
    this.secret = options.secret;
    this.fetchImpl = (options.fetchImpl ?? fetch).bind(globalThis);
  }

  async query(q: ITelemetryQuery): Promise<ITelemetryQueryResult> {
    const url = new URL(`${this.baseUrl}/v1/query`);
    appendQueryParams(url, q);
    const res = await this.fetchImpl(url.toString(), {
      headers: { [INGEST_SECRET_HEADER]: this.secret },
    });
    if (!res.ok) throw new Error(`Telemetry query failed (${res.status})`);
    return await res.json() as ITelemetryQueryResult;
  }

  async pipeline(q: IPipelineQuery): Promise<IPipelineResult> {
    const url = new URL(`${this.baseUrl}/v1/pipeline`);
    url.searchParams.set('projectId', q.projectId);
    if (q.from) url.searchParams.set('from', q.from);
    if (q.to) url.searchParams.set('to', q.to);
    if (q.route) url.searchParams.set('route', q.route);
    for (const f of q.attrFilters ?? []) {
      url.searchParams.set(`attr.${f.key}`, f.value);
    }
    const res = await this.fetchImpl(url.toString(), {
      headers: { [INGEST_SECRET_HEADER]: this.secret },
    });
    if (!res.ok) throw new Error(`Telemetry pipeline query failed (${res.status})`);
    return await res.json() as IPipelineResult;
  }

  async tail(projectId: string, signal?: AbortSignal): Promise<Response> {
    const url = new URL(`${this.baseUrl}/v1/tail`);
    url.searchParams.set('projectId', projectId);
    return await this.fetchImpl(url.toString(), {
      headers: { [INGEST_SECRET_HEADER]: this.secret },
      ...(signal ? { signal } : {}),
    });
  }
}
