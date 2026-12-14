import type { ITelemetryEvent, ITelemetrySink } from './types';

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
 * Buffered fire-and-forget sink that ships server RequestTrace envelopes to an HTTP collector.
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
              'x-mosetta-ingest-secret': this.secret,
            },
            body: JSON.stringify({ events: batch }),
            redirect: 'error',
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
