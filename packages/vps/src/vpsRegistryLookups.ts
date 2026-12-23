import { channel } from 'node:diagnostics_channel';
import { VpsStorageError } from './errors';

const profile = channel('mosetta.vps.lookup');
type TLookupKind = 'browser' | 'manifest' | 'project';
const MAX_LOOKUPS = 64;
const MAX_WAIT_MS = 2_000;
const MAX_IDLE_MS = 50;
const MAX_SERIES_MS = 250;
const BURST_BACKLOG = 4;
const BURST_AGE_MS = 32;

interface ILookup<T> {
  readonly sql: string;
  readonly params: readonly string[];
  readonly kind: TLookupKind;
  readonly created: number;
  timer?: ReturnType<typeof setTimeout>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

type TRead<T> = (sql: string, params: readonly string[]) => Promise<T>;
export type TRegistryGroup<T> = (items: readonly { readonly sql: string; readonly key: string }[]) => Promise<readonly (T | null)[]>;
type TLease<T> = (run: (read: TRead<T>, group?: TRegistryGroup<T>) => Promise<void>) => Promise<void>;
const GROUP_SIZE = 4;

/** Consecutive trusted, parameterized SELECTs can share one primary connection.
 * Execute every statement at its own autocommit boundary, including identical
 * concurrent lookups. Never hold a transaction, user callback or response here. */
export class VpsRegistryLookups<T> {
  private readonly queue: ILookup<T>[] = [];

  private active = false;

  private assisting = false;

  private wake?: () => void;

  private yieldRequested = false;

  constructor(
    private readonly lease: TLease<T>,
    private readonly spareAvailable?: () => boolean,
  ) {}

  /** Give the last slot back to a waiting guard as soon as the current statement settles. */
  yieldSlot(): void {
    this.yieldRequested = true;
    this.wake?.();
  }

  execute(sql: string, params: readonly string[], kind: TLookupKind = 'project'): Promise<T> {
    if (this.queue.length >= MAX_LOOKUPS) return Promise.reject(new VpsStorageError('Registry lookup queue full'));
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const job: ILookup<T> = { sql, params, kind, created: performance.now(), resolve, reject };
    job.timer = setTimeout(() => {
      const index = this.queue.indexOf(job);
      if (index === -1) return;
      this.queue.splice(index, 1);
      reject(new VpsStorageError('Registry lookup wait ended'));
    }, MAX_WAIT_MS);
    this.queue.push(job);
    if (!this.active) void this.start();
    else {
      this.wake?.();
      if (!this.assisting && this.queue.length >= BURST_BACKLOG && !this.yieldRequested
        && job.created - this.queue[0].created >= BURST_AGE_MS && this.spareAvailable?.()) {
        void this.assist();
      }
    }
    return promise;
  }

  // A busy event loop can serialize independent reads behind a single completion.
  // Borrow one existing read slot only for a sustained backlog, never for idle time.
  private async assist(): Promise<void> {
    this.assisting = true;
    try {
      await this.lease((read, group) => this.series(read, true, group));
    } catch {
      // safe: an acquisition failure leaves queued jobs with the original reader.
      // Each dispatched statement settles its own result before session release.
    } finally {
      this.assisting = false;
    }
  }

  private async start(): Promise<void> {
    this.active = true;
    try {
      while (this.queue.length) await this.lease((read, group) => this.series(read, false, group));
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

  private needsAssistance(): boolean {
    // Leave the next job for the original reader and never hold the last guard slot idle.
    return !this.yieldRequested && this.queue.length >= 2 && Boolean(this.spareAvailable?.());
  }

  // Never wait to fill a group. Only the first four queued primary reads
  // can travel together, and a manifest (potentially a large blob) stays
  // on the ordinary path. The native worker still runs separate SELECTs.
  private canGroup(): boolean {
    if (this.queue.length < GROUP_SIZE || this.yieldRequested) return false;
    for (let i = 0; i < GROUP_SIZE; i++) {
      const job = this.queue[i];
      if (job.kind === 'manifest' || job.params.length !== 1 || job.params[0].length > 2048) return false;
    }
    return performance.now() - this.queue[0].created < MAX_WAIT_MS;
  }

  private async dispatchGroup(group: TRegistryGroup<T>, assisting: boolean): Promise<boolean> {
    const jobs = this.queue.splice(0, GROUP_SIZE);
    for (const job of jobs) clearTimeout(job.timer);
    try {
      if (profile.hasSubscribers) {
        const now = performance.now();
        for (const job of jobs) profile.publish({ kind: job.kind, ms: now - job.created, assisting });
      }
      const values = await group(jobs.map(job => ({ sql: job.sql, key: job.params[0] })));
      if (values.length !== GROUP_SIZE) throw new VpsStorageError('Invalid registry response');
      let healthy = true;
      for (const [i, job] of jobs.entries()) {
        const result = values[i];
        if (result == null) {
          healthy = false;
          job.reject(new VpsStorageError('Registry lookup failed'));
        } else job.resolve(result);
      }
      return healthy;
    } catch (error) {
      // safe: all submitted reads settle once. Discard this lease on any failure.
      for (const job of jobs) job.reject(error);
      return false;
    }
  }

  private async dispatchOne(read: TRead<T>, assisting: boolean): Promise<boolean> {
    const job = this.queue.shift();
    if (!job) return false;
    clearTimeout(job.timer);
    const wait = performance.now() - job.created;
    if (wait >= MAX_WAIT_MS) {
      job.reject(new VpsStorageError('Registry lookup wait ended'));
      return true;
    }
    try {
      if (profile.hasSubscribers) profile.publish({ kind: job.kind, ms: wait, assisting });
      job.resolve(await read(job.sql, job.params));
      return true;
    } catch (error) {
      // safe: propagate the error to this caller, then discard the failed session.
      job.reject(error);
      return false;
    }
  }

  private async series(read: TRead<T>, assisting: boolean, group?: TRegistryGroup<T>): Promise<void> {
    if (!assisting) this.yieldRequested = false;
    const end = performance.now() + MAX_SERIES_MS;
    for (let i = 0; i < MAX_LOOKUPS && performance.now() < end; i++) {
      if (assisting && !this.needsAssistance()) return;
      if (!this.queue.length) {
        const idle = Promise.withResolvers<void>();
        this.wake = idle.resolve;
        const timer = setTimeout(this.wake, MAX_IDLE_MS);
        await idle.promise;
        clearTimeout(timer);
        this.wake = undefined;
        if (this.yieldRequested || performance.now() >= end) return;
      }
      if (group && i + GROUP_SIZE <= MAX_LOOKUPS && this.canGroup()) {
        if (!(await this.dispatchGroup(group, assisting))) return;
        i += GROUP_SIZE - 1;
      } else if (!(await this.dispatchOne(read, assisting))) return;
      if (this.yieldRequested) return;
    }
  }
}
