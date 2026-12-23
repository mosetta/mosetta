import { VpsStorageError } from './errors';

const MAX_LOOKUPS = 64;
const MAX_WAIT_MS = 2_000;
const MAX_IDLE_MS = 50;
const MAX_SERIES_MS = 250;

interface ILookup<T> {
  readonly sql: string;
  readonly params: readonly string[];
  readonly created: number;
  timer?: ReturnType<typeof setTimeout>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

type TRead<T> = (sql: string, params: readonly string[]) => Promise<T>;
type TLease<T> = (run: (read: TRead<T>) => Promise<void>) => Promise<void>;

/** Consecutive trusted, parameterized SELECTs can share one primary connection.
 * Execute every statement at its own autocommit boundary, including identical
 * concurrent lookups. Never hold a transaction, user callback or response here. */
export class VpsRegistryLookups<T> {
  private readonly queue: ILookup<T>[] = [];

  private active = false;

  private wake?: () => void;

  private yieldRequested = false;

  constructor(private readonly lease: TLease<T>) {}

  /** Give the last slot back to a waiting guard as soon as the current statement settles. */
  yieldSlot(): void {
    this.yieldRequested = true;
    this.wake?.();
  }

  execute(sql: string, params: readonly string[]): Promise<T> {
    if (this.queue.length >= MAX_LOOKUPS) return Promise.reject(new VpsStorageError('Registry lookup queue full'));
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const job: ILookup<T> = { sql, params, created: performance.now(), resolve, reject };
    job.timer = setTimeout(() => {
      const index = this.queue.indexOf(job);
      if (index === -1) return;
      this.queue.splice(index, 1);
      reject(new VpsStorageError('Registry lookup wait ended'));
    }, MAX_WAIT_MS);
    this.queue.push(job);
    if (!this.active) void this.start();
    else this.wake?.();
    return promise;
  }

  private async start(): Promise<void> {
    this.active = true;
    try {
      while (this.queue.length) await this.lease(read => this.series(read));
    } catch (error) {
      // safe: propagate acquisition failures to all waiters without replaying completed reads.
      for (const job of this.queue.splice(0)) {
        clearTimeout(job.timer);
        job.reject(error);
      }
    } finally {
      this.active = false;
    }
  }

  private async series(read: TRead<T>): Promise<void> {
    this.yieldRequested = false;
    const end = performance.now() + MAX_SERIES_MS;
    for (let i = 0; i < MAX_LOOKUPS && performance.now() < end; i++) {
      if (!this.queue.length) {
        const idle = Promise.withResolvers<void>();
        this.wake = idle.resolve;
        const timer = setTimeout(this.wake, MAX_IDLE_MS);
        await idle.promise;
        clearTimeout(timer);
        this.wake = undefined;
        if (this.yieldRequested || performance.now() >= end) return;
      }
      const job = this.queue.shift();
      if (!job) return;
      clearTimeout(job.timer);
      if (performance.now() - job.created >= MAX_WAIT_MS) {
        job.reject(new VpsStorageError('Registry lookup wait ended'));
        continue;
      }
      try {
        job.resolve(await read(job.sql, job.params));
        if (this.yieldRequested) return;
      } catch (error) {
        // safe: propagate the error to this caller, then discard the failed session.
        job.reject(error);
        return;
      }
    }
  }
}
