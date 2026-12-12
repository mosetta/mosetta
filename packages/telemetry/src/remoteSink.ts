import { AppError } from '@mosetta/core';
import { TelemetryQueryError, TelemetryStorageError } from './errors';
import { INGEST_SECRET_HEADER } from './ingest';
import type { ITelemetryMqlReader } from './queryEngine';
import type { ITelemetryMqlBatchRequest, ITelemetryMqlBatchResult } from './queryMqlTypes';
import type { ITelemetryEventSchema } from './schema';
import type {
  IAggregateQuery,
  IAggregateResult,
  IPipelineQuery,
  IPipelineResult,
  ISymbolicatedStackRecord,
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

export interface IHttpTelemetryReaderOptions {
  readonly ingestUrl: string;
  readonly secret: string;
  readonly fetchImpl?: typeof fetch;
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
          // fallback: count batch as dropped and stop flushing until next cycle so host requests never fail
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

export interface ITelemetryReader extends ITelemetryMqlReader {
  pipeline(q: IPipelineQuery): Promise<IPipelineResult>;
  tail?(projectId: string, signal?: AbortSignal, q?: string): Promise<Response>;
  syncSchema?(projectId: string, events: readonly ITelemetryEventSchema[], schemaHash: string): Promise<void>;
  putSymbolicated?(records: readonly ISymbolicatedStackRecord[]): Promise<void>;
}

const STRING_QUERY_FIELDS: ReadonlyArray<keyof ITelemetryQuery> = [
  'from',
  'to',
  'q',
  'traceId',
  'route',
  'name',
  'stage',
  'kind',
  'level',
  'tileName',
  'errorFingerprint',
  'search',
];

function appendQueryParams(url: URL, q: ITelemetryQuery): void {
  url.searchParams.set('projectId', q.projectId);
  for (const field of STRING_QUERY_FIELDS) {
    const val = q[field];
    if (typeof val === 'string' && val) url.searchParams.set(field, val);
  }
  if (q.limit !== undefined) url.searchParams.set('limit', String(q.limit));
  if (q.offset !== undefined) url.searchParams.set('offset', String(q.offset));
  for (const f of q.attrFilters ?? []) {
    url.searchParams.set(`attr.${f.key}`, f.value);
  }
}

async function throwForErrorResponse(res: Response, fallbackLabel: string): Promise<never> {
  if (res.status === 400) {
    try {
      const body = await res.json() as { error?: { code?: string; message?: string; offset?: number } };
      if (body?.error?.code === 'INVALID_QUERY') {
        throw new TelemetryQueryError(body.error.message ?? 'Invalid telemetry query', Number(body.error.offset ?? 0));
      }
    } catch (err) {
      if (AppError.isAppError<TelemetryQueryError>(err, 'INVALID_QUERY')) throw err;
      // fallback: non-JSON or unrecognized 400 payload falls through to TelemetryStorageError
    }
  }
  throw TelemetryStorageError.remoteRead(fallbackLabel, res.status);
}

/** HTTP client used by project hosts to read telemetry queries, pipeline graphs, aggregates, and live tail from telemetry-ingest. */
export class HttpTelemetryReader implements ITelemetryReader {
  private readonly baseUrl: string;

  private readonly secret: string;

  private readonly fetchImpl: typeof fetch;

  constructor(options: IHttpTelemetryReaderOptions) {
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
    if (!res.ok) await throwForErrorResponse(res, 'Telemetry query failed');
    return await res.json() as ITelemetryQueryResult;
  }

  async queryBatch(request: ITelemetryMqlBatchRequest): Promise<ITelemetryMqlBatchResult> {
    const { signal, ...body } = request;
    const deadline = AbortSignal.timeout(15_000);
    const res = await this.fetchImpl(`${this.baseUrl}/v1/query`, {
      method: 'POST',
      headers: { [INGEST_SECRET_HEADER]: this.secret, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    if (!res.ok) await throwForErrorResponse(res, 'Telemetry batch query failed');
    return await res.json() as ITelemetryMqlBatchResult;
  }

  async pipeline(q: IPipelineQuery): Promise<IPipelineResult> {
    const url = new URL(`${this.baseUrl}/v1/pipeline`);
    url.searchParams.set('projectId', q.projectId);
    if (q.from) url.searchParams.set('from', q.from);
    if (q.to) url.searchParams.set('to', q.to);
    if (q.q) url.searchParams.set('q', q.q);
    if (q.route) url.searchParams.set('route', q.route);
    for (const f of q.attrFilters ?? []) {
      url.searchParams.set(`attr.${f.key}`, f.value);
    }
    const res = await this.fetchImpl(url.toString(), {
      headers: { [INGEST_SECRET_HEADER]: this.secret },
    });
    if (!res.ok) await throwForErrorResponse(res, 'Telemetry pipeline query failed');
    return await res.json() as IPipelineResult;
  }

  async aggregate(q: IAggregateQuery): Promise<IAggregateResult> {
    const url = new URL(`${this.baseUrl}/v1/aggregate`);
    url.searchParams.set('projectId', q.projectId);
    if (q.from) url.searchParams.set('from', q.from);
    if (q.to) url.searchParams.set('to', q.to);
    url.searchParams.set('q', q.q);
    const res = await this.fetchImpl(url.toString(), {
      headers: { [INGEST_SECRET_HEADER]: this.secret },
    });
    if (!res.ok) await throwForErrorResponse(res, 'Telemetry aggregate query failed');
    return await res.json() as IAggregateResult;
  }

  async tail(projectId: string, signal?: AbortSignal, q?: string): Promise<Response> {
    const url = new URL(`${this.baseUrl}/v1/tail`);
    url.searchParams.set('projectId', projectId);
    if (q) url.searchParams.set('q', q);
    return await this.fetchImpl(url.toString(), {
      headers: { [INGEST_SECRET_HEADER]: this.secret },
      ...(signal ? { signal } : {}),
    });
  }

  async syncSchema(projectId: string, events: readonly ITelemetryEventSchema[], schemaHash: string): Promise<void> {
    try {
      await this.fetchImpl(`${this.baseUrl}/v1/schema`, {
        method: 'PUT',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          [INGEST_SECRET_HEADER]: this.secret,
        },
        body: JSON.stringify({ projectId, schemaHash, events }),
      });
    } catch {
      // safe: best-effort sync; ingest falls back to standard sanitization if unreachable
    }
  }

  async putSymbolicated(records: readonly ISymbolicatedStackRecord[]): Promise<void> {
    if (records.length === 0) return;
    try {
      await this.fetchImpl(`${this.baseUrl}/v1/symbolicated`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          [INGEST_SECRET_HEADER]: this.secret,
        },
        body: JSON.stringify({ records }),
      });
    } catch {
      // safe: best-effort write-through cache; failed insert never breaks query response
    }
  }
}
