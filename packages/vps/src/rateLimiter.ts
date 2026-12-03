import type { IRateLimiter } from '@mosetta/host-platform/host';

export interface IInMemoryRateLimiterOptions {
  /** Maximum number of allowed hits per key within `periodMs` (default: 30). */
  readonly limit?: number;
  /** Sliding window length in milliseconds (default: 60_000). */
  readonly periodMs?: number;
  /** Upper bound on tracked keys before pruning and LRU eviction (default: 10_000). */
  readonly maxKeys?: number;
  /** Interval in hits between opportunistic stale-entry pruning sweeps (default: 256). */
  readonly pruneInterval?: number;
  /** Clock function returning milliseconds since epoch (default: `Date.now`). */
  readonly now?: () => number;
}

const DEFAULT_LIMIT = 30;
const DEFAULT_PERIOD_MS = 60_000;
const DEFAULT_MAX_KEYS = 10_000;
const DEFAULT_PRUNE_INTERVAL = 256;

/**
 * Bounded sliding-window in-memory rate limiter implementing `IRateLimiter`.
 * Periodically prunes expired buckets and evicts least-recently-used keys so memory stays bounded.
 */
export class InMemoryRateLimiter implements IRateLimiter {
  private readonly buckets = new Map<string, number[]>();

  private readonly maxHits: number;

  private readonly periodMs: number;

  private readonly maxKeys: number;

  private readonly pruneInterval: number;

  private readonly now: () => number;

  private sweep: MapIterator<[string, number[]]> | null = null;

  /** Sample a fixed number of buckets per interval. Admission evicts one LRU key at capacity. */
  private tickPrune(at: number): void {
    this.operations += 1;
    if (this.operations % this.pruneInterval !== 0) return;
    this.sweep ??= this.buckets.entries();
    const cutoff = at - this.periodMs;
    for (let checked = 0; checked < 16; checked++) {
      const entry = this.sweep.next();
      if (entry.done) {
        this.sweep = null;
        break;
      }
      const [key, timestamps] = entry.value;
      if (timestamps.every((ts) => ts <= cutoff)) this.buckets.delete(key);
    }
  }

  private operations = 0;

  constructor(options: IInMemoryRateLimiterOptions = {}) {
    this.maxHits = Math.max(1, options.limit ?? DEFAULT_LIMIT);
    this.periodMs = Math.max(1, options.periodMs ?? DEFAULT_PERIOD_MS);
    this.maxKeys = Math.max(1, options.maxKeys ?? DEFAULT_MAX_KEYS);
    this.pruneInterval = Math.max(1, options.pruneInterval ?? DEFAULT_PRUNE_INTERVAL);
    this.now = options.now ?? Date.now;
  }

  /** Number of keys currently tracked (useful for diagnostics and tests). */
  get size(): number {
    return this.buckets.size;
  }

  /** Removes all expired buckets and trims down to `maxKeys`. */
  prune(at = this.now()): void {
    const cutoff = at - this.periodMs;
    for (const [key, timestamps] of this.buckets) {
      const active = timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        this.buckets.delete(key);
      } else if (active.length !== timestamps.length) {
        this.buckets.set(key, active);
      }
    }
    while (this.buckets.size > this.maxKeys) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
  }

  limit(options: { key: string }): Promise<{ success: boolean }> {
    const at = this.now();
    this.tickPrune(at);
    const cutoff = at - this.periodMs;
    const existing = this.buckets.get(options.key);
    const active = existing ? existing.filter((ts) => ts > cutoff) : [];
    // Refresh LRU order.
    this.buckets.delete(options.key);
    if (active.length >= this.maxHits) {
      this.buckets.set(options.key, active);
      return Promise.resolve({ success: false });
    }
    active.push(at);
    if (this.buckets.size >= this.maxKeys) {
      const oldest = this.buckets.keys().next().value;
      if (oldest !== undefined) this.buckets.delete(oldest);
    }
    this.buckets.set(options.key, active);
    return Promise.resolve({ success: true });
  }
}
