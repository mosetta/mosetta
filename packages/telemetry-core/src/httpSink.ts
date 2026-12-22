import type { ITelemetryEvent, ITelemetrySink } from './types';

export interface IHttpTelemetrySinkOptions {
  readonly ingestUrl: string;
  readonly secret: string;
  readonly fetchImpl?: typeof fetch;
  /** Flush interval in ms (set 0 for per-request waitUntil flushing on stateless edge workers). */
  readonly flushIntervalMs?: number;
  readonly maxBatchSize?: number;
  readonly maxBufferSize?: number;
  /** Bound a delivery cycle in ms (default 10000), including all its sequential batches. */
  readonly requestTimeoutMs?: number;
  /** Upper bound for one request body in UTF-8 bytes (default 448 KiB, below the collector's 512 KiB limit). */
  readonly maxBatchBytes?: number;
}

const NON_ASCII = /[\u0080-\uffff]/;
const encoder = new TextEncoder();

function positiveInteger(value: number | undefined, fallback: number): number {
  return value === undefined || !Number.isFinite(value) ? fallback : Math.max(1, Math.floor(value));
}

function utf8Length(text: string): number {
  return NON_ASCII.test(text) ? encoder.encode(text).byteLength : text.length;
}

/** Releases the connection without reading the collector's reply. Safe for test doubles without a stream body. */
function discardBody(res: Response): void {
  try {
    void res.body?.cancel().catch(() => undefined);
  } catch {
    // safe: the reply is unused; failing to release it must not count as a delivery failure.
  }
}

/**
 * Buffered fire-and-forget sink that ships server RequestTrace envelopes to an HTTP collector.
 * On VPS (long-lived process) set flushIntervalMs ~ 1500ms; on stateless edge workers call flush() in waitUntil.
 */
export class HttpTelemetrySink implements ITelemetrySink {
  private readonly endpoint: string;

  private readonly secret: string;

  private readonly fetchImpl: typeof fetch;

  private readonly maxBatchSize: number;

  private readonly maxBufferSize: number;

  private readonly requestTimeoutMs: number;

  private readonly maxBatchBytes: number;

  private readonly buffer: ITelemetryEvent[] = [];

  private timer: ReturnType<typeof setInterval> | null = null;

  private active: Promise<void> | null = null;

  private queued: Promise<void> | null = null;

  private droppedCount = 0;

  constructor(options: IHttpTelemetrySinkOptions) {
    const base = options.ingestUrl.replace(/\/+$/, '');
    this.endpoint = base.endsWith('/v1/server') ? base : `${base}/v1/server`;
    this.secret = options.secret;
    this.fetchImpl = (options.fetchImpl ?? fetch).bind(globalThis);
    this.maxBufferSize = positiveInteger(options.maxBufferSize, 5000);
    this.maxBatchSize = Math.min(this.maxBufferSize, 2000, positiveInteger(options.maxBatchSize, 300));
    this.requestTimeoutMs = positiveInteger(options.requestTimeoutMs, 10_000);
    this.maxBatchBytes = Math.min(512 * 1024, positiveInteger(options.maxBatchBytes, 448 * 1024));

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
    const available = this.maxBufferSize - this.buffer.length;
    // Admit a correlated envelope atomically, even when it exceeds the entire buffer.
    // Uncorrelated bulk events can still fill the remaining slots individually.
    const accepted = events.length > available && events.some(event => event.traceId)
      ? 0 : Math.min(available, events.length);
    this.droppedCount += events.length - accepted;
    for (let i = 0; i < accepted; i++) this.buffer.push(events[i]);
    if (this.buffer.length >= this.maxBatchSize) {
      void this.flush();
    }
  }

  /**
   * Resolves once every event buffered before this call was sent or dropped, so a request's
   * waitUntil covers its own events. A cycle only takes what was buffered when it started;
   * later callers share the next cycle, which keeps each wait bounded under a slow collector.
   */
  flush(): Promise<void> {
    if (this.queued) return this.queued;
    if (this.active) {
      if (!this.buffer.length) return this.active;
      const queued = this.active.then(() => {
        this.queued = null;
        return this.startCycle();
      });
      this.queued = queued;
      return queued;
    }
    return this.startCycle();
  }

  private startCycle(): Promise<void> {
    if (this.buffer.length === 0) return Promise.resolve();
    // Defer serialization and I/O until the next task on both Web API and Node hosts.
    const cycle: Promise<void> = new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    })
      .then(() => this.drain(this.buffer.length))
      .finally(() => {
        if (this.active === cycle) this.active = null;
      });
    this.active = cycle;
    return cycle;
  }

  private async drain(limit: number): Promise<void> {
    const deadline = Date.now() + this.requestTimeoutMs;
    let left = limit;
    while (left > 0) {
      const { body, count } = this.takeBatch(Math.min(left, this.maxBatchSize));
      left -= count;
      if (body === null) {
        this.droppedCount += count;
        continue;
      }
      try {
        const res = await this.send(body, deadline - Date.now());
        if (!res) {
          this.droppedCount += count;
          break;
        }
        discardBody(res);
        if (!res.ok) this.droppedCount += count;
      } catch {
        // fallback: stop this cycle on a transport failure. A submitted batch cannot be replayed safely.
        this.droppedCount += count;
        break;
      }
    }
    // A failed or timed out cycle owns only its original prefix. Keep later callers' events queued.
    if (left > 0) this.droppedCount += this.buffer.splice(0, left).length;
  }

  private takeBatch(max: number): { readonly body: string | null; readonly count: number } {
    let count = max;
    for (;;) {
      try {
        const body = JSON.stringify({ events: this.buffer.slice(0, count) });
        // Three UTF-8 bytes per UTF-16 unit is an upper bound for the serialized JSON.
        if (body.length * 3 <= this.maxBatchBytes || utf8Length(body) <= this.maxBatchBytes) {
          this.buffer.splice(0, count);
          return { body, count };
        }
      } catch {
        // fallback: narrow the batch to isolate an unserializable event.
      }
      if (count === 1) {
        this.buffer.shift();
        return { body: null, count };
      }
      count = Math.ceil(count / 2);
    }
  }

  private async send(body: string, remainingMs: number): Promise<Response | null> {
    if (remainingMs <= 0) return null;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(null);
      }, remainingMs);
    });
    try {
      return await Promise.race([
        this.fetchImpl(this.endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'x-mosetta-ingest-secret': this.secret,
          },
          body,
          redirect: 'error',
          signal: controller.signal,
        }),
        expired,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  close(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
