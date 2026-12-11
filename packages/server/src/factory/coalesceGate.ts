// Workerd-safe in-flight coalescing: concurrent callers wait on their own request-local timers
// while a single leader performs I/O and publishes a plain resolved value (never sharing I/O promises
// across Cloudflare Workers requests).

const POLL_MS = 10;
const MAX_WAIT_MS = 10_000;

interface ISettledEntry<T> {
  readonly value: T;
  readonly finishedAt: number;
}

/**
 * Coalesces concurrent loads under the same key without sharing cross-request Promises.
 * Callers that start while a load is already in flight wait on their own timers and reuse the
 * completed value when `finishedAt >= startedAt`, keeping sequential `ttlMs = 0` calls fresh.
 */
export class CoalesceGate {
  private seq = 0;

  private readonly pending = new Map<string, { readonly seq: number; readonly since: number }>();

  private readonly recent = new Map<string, ISettledEntry<unknown>>();

  constructor(private readonly maxEntries = 128) {}

  async run<T>(key: string, load: () => Promise<T>, readFresh?: () => T | undefined): Promise<T> {
    const immediate = readFresh?.();
    if (immediate !== undefined) return immediate;

    const waiterStartedAt = Date.now();
    const active = this.pending.get(key);
    if (active !== undefined) {
      while (this.pending.get(key)?.seq === active.seq && Date.now() - active.since < MAX_WAIT_MS) {
        await new Promise<void>((resolve) => setTimeout(resolve, POLL_MS));
      }
      const afterCache = readFresh?.();
      if (afterCache !== undefined) return afterCache;
      const settled = this.recent.get(key) as ISettledEntry<T> | undefined;
      if (settled && settled.finishedAt >= waiterStartedAt) return settled.value;
    }

    const mine = ++this.seq;
    this.pending.set(key, { seq: mine, since: Date.now() });
    try {
      const value = await load();
      this.record(key, value, Date.now());
      return value;
    } finally {
      if (this.pending.get(key)?.seq === mine) this.pending.delete(key);
    }
  }

  delete(key: string): void {
    this.recent.delete(key);
  }

  clear(): void {
    this.recent.clear();
  }

  private record<T>(key: string, value: T, finishedAt: number): void {
    if (this.recent.size >= this.maxEntries && !this.recent.has(key)) {
      const oldest = this.recent.keys().next().value;
      if (oldest !== undefined) this.recent.delete(oldest);
    }
    this.recent.set(key, { value, finishedAt });
  }
}
