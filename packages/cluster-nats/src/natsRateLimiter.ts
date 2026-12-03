// Architectural invariants for NatsRateLimiter:
// - Zero external dependencies, zero `node:*`, and zero `cloudflare:*` (Web Standard `WebSocket` only).
// - 0 ms hot-path guarantee: `limit()` checks the local sliding window synchronously in RAM and
//   broadcasts accepted hits asynchronously via `bus.publish()` (`excludeSelf: true`), never awaiting
//   network I/O on the request path.
// - Graceful degradation: if NATS disconnects or is unreachable, limiting falls back seamlessly to
//   local in-memory enforcement without throwing or blocking traffic.
import type { IClusterBus } from './natsClusterBus';
import type { INatsSubscription } from './natsWsClient';

export interface INatsRateLimiterOptions {
  readonly bus: IClusterBus;
  /** Topic under the cluster bus prefix used to broadcast accepted hits (default: `ratelimit.hit`). */
  readonly topic?: string;
  /** Maximum allowed hits per key within `periodMs` across the entire cluster (default: 30). */
  readonly limit?: number;
  /** Sliding window duration in milliseconds (default: 60_000). */
  readonly periodMs?: number;
  /** Upper bound on locally tracked keys (default: 10_000). */
  readonly maxKeys?: number;
  /** Opportunistic prune interval in operations (default: 256). */
  readonly pruneInterval?: number;
  /** Clock returning milliseconds since epoch (default: `Date.now`). */
  readonly now?: () => number;
}

interface IRateLimitHitEvent {
  readonly key: string;
  readonly ts: number;
}

const DEFAULT_LIMIT = 30;
const DEFAULT_PERIOD_MS = 60_000;
const DEFAULT_MAX_KEYS = 10_000;
const DEFAULT_PRUNE_INTERVAL = 256;

/**
 * Zero-added-latency distributed sliding-window rate limiter over `NatsClusterBus`.
 * Evaluates limits locally in memory, asynchronously broadcasts accepted hits to peer nodes,
 * and degrades gracefully to local limiting whenever NATS is unreachable.
 */
export class NatsRateLimiter {
  private readonly bus: IClusterBus;

  private readonly topic: string;

  private readonly maxHits: number;

  private readonly periodMs: number;

  private readonly maxKeys: number;

  private readonly pruneInterval: number;

  private readonly now: () => number;

  private readonly buckets = new Map<string, number[]>();

  private readonly subscription: INatsSubscription;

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

  constructor(options: INatsRateLimiterOptions) {
    this.bus = options.bus;
    this.topic = options.topic?.trim() || 'ratelimit.hit';
    this.maxHits = Math.max(1, options.limit ?? DEFAULT_LIMIT);
    this.periodMs = Math.max(1, options.periodMs ?? DEFAULT_PERIOD_MS);
    this.maxKeys = Math.max(1, options.maxKeys ?? DEFAULT_MAX_KEYS);
    this.pruneInterval = Math.max(1, options.pruneInterval ?? DEFAULT_PRUNE_INTERVAL);
    this.now = options.now ?? Date.now;
    this.subscription = this.bus.subscribe<IRateLimitHitEvent>(
      this.topic,
      (event) => {
        if (!event || typeof event.key !== 'string' || !Number.isFinite(event.ts)) return;
        this.recordPeerHit(event.key, event.ts);
      },
      { excludeSelf: true },
    );
  }

  get size(): number {
    return this.buckets.size;
  }

  limit(options: { readonly key: string }): Promise<{ readonly success: boolean }> {
    const at = this.now();
    this.tickPrune(at);
    const active = this.activeTimestamps(options.key, at);
    this.buckets.delete(options.key);
    if (active.length >= this.maxHits) {
      this.buckets.set(options.key, active);
      return Promise.resolve({ success: false });
    }
    active.push(at);
    this.evictIfFull();
    this.buckets.set(options.key, active);
    this.bus.publish<IRateLimitHitEvent>(this.topic, { key: options.key, ts: at });
    return Promise.resolve({ success: true });
  }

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

  dispose(): void {
    this.subscription.unsubscribe();
  }

  private recordPeerHit(key: string, ts: number): void {
    const at = this.now();
    const cutoff = at - this.periodMs;
    if (ts <= cutoff) return;
    this.tickPrune(at);
    const active = this.activeTimestamps(key, at);
    this.buckets.delete(key);
    active.push(Math.min(at, ts));
    if (active.length > this.maxHits) {
      // Peer messages can arrive out of order. Only the newest maxHits affect the decision.
      active.sort((a, b) => a - b);
      active.splice(0, active.length - this.maxHits);
    }
    this.evictIfFull();
    this.buckets.set(key, active);
  }

  private activeTimestamps(key: string, at: number): number[] {
    const cutoff = at - this.periodMs;
    const existing = this.buckets.get(key);
    return existing ? existing.filter((ts) => ts > cutoff) : [];
  }

  private evictIfFull(): void {
    if (this.buckets.size >= this.maxKeys) {
      const oldest = this.buckets.keys().next().value;
      if (oldest !== undefined) this.buckets.delete(oldest);
    }
  }
}
