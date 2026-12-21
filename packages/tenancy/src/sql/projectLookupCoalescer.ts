// Workerd-safe in-flight coalescing for concurrent project record lookups.
// Never shares cross-request I/O Promises; waiters poll on their own request-local timers
// and accept only results settled at or after the waiter started (`finishedAt >= waiterStartedAt`),
// guaranteeing zero staleness for sequential reads.

const POLL_MS = 10;
const MAX_WAIT_MS = 10_000;

interface ISettledLookup<T> {
  readonly value: T;
  readonly finishedAt: number;
}

/** Coalesces concurrent project lookups per SQL binding without cross-request Promise sharing. */
export class ProjectLookupCoalescer {
  private static readonly byBinding = new WeakMap<object, ProjectLookupCoalescer>();

  private seq = 0;

  private readonly pending = new Map<string, { readonly seq: number; readonly since: number }>();

  private readonly recent = new Map<string, ISettledLookup<unknown>>();

  static forBinding(binding: object): ProjectLookupCoalescer {
    let coalescer = ProjectLookupCoalescer.byBinding.get(binding);
    if (!coalescer) {
      coalescer = new ProjectLookupCoalescer();
      ProjectLookupCoalescer.byBinding.set(binding, coalescer);
    }
    return coalescer;
  }

  async run<T>(key: string, load: (current: () => boolean) => Promise<T>): Promise<T> {
    const waiterStartedAt = Date.now();
    const active = this.pending.get(key);
    if (active !== undefined) {
      while (this.pending.get(key)?.seq === active.seq && Date.now() - active.since < MAX_WAIT_MS) {
        await new Promise<void>((resolve) => setTimeout(resolve, POLL_MS));
      }
      const settled = this.recent.get(key) as ISettledLookup<T> | undefined;
      if (settled && settled.finishedAt >= waiterStartedAt) return settled.value;
    }

    const mine = ++this.seq;
    this.pending.set(key, { seq: mine, since: Date.now() });
    const current = () => this.pending.get(key)?.seq === mine;
    try {
      const value = await load(current);
      if (current()) this.record(key, value, Date.now());
      return value;
    } finally {
      if (current()) this.pending.delete(key);
    }
  }

  clear(): void {
    // Already-running lookups may still finish for their caller, never for a later reader.
    this.pending.clear();
    this.recent.clear();
  }

  private record<T>(key: string, value: T, finishedAt: number): void {
    if (this.recent.size >= 256 && !this.recent.has(key)) {
      const oldest = this.recent.keys().next().value;
      if (oldest !== undefined) this.recent.delete(oldest);
    }
    this.recent.set(key, { value, finishedAt });
  }
}
