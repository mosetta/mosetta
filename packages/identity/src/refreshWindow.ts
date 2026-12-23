const MAX_KEYS = 512;
const MAX_WAITERS = 256;
const MAX_AGE_MS = 1000;

interface IRefresh {
  readonly until: number;
}

/** A marker contains no transport or promise. A waiting request uses its own
 * timers and can only reuse a completed, validated entry via a normal hit. */
export class RefreshWindow {
  private readonly active = new Map<string, IRefresh>();

  private waiting = 0;

  wait(key: string): Promise<void> | undefined {
    const marker = this.active.get(key);
    if (!marker || this.waiting >= MAX_WAITERS) return undefined;
    return this.poll(key, marker);
  }

  private async poll(key: string, marker: IRefresh): Promise<void> {
    this.waiting++;
    try {
      // Bound both iterations and elapsed time, including clocks that stop advancing.
      for (const ms of [4, 8, 16, 32, 32, 32, 32, 32]) {
        if (this.active.get(key) !== marker || marker.until <= Date.now()) return;
        await new Promise<void>(resolve => setTimeout(resolve, ms));
      }
    } finally {
      this.waiting--;
    }
  }

  async load<T>(key: string, fresh: boolean, read: (publishable: () => boolean) => Promise<T>): Promise<T> {
    const now = Date.now();
    const previous = this.active.get(key);
    // A slow or failed fill must never force another event to borrow its result.
    if (!fresh && previous && previous.until > now) return read(() => false);
    if (!previous && this.active.size >= MAX_KEYS) {
      for (const [name, marker] of this.active) if (marker.until <= now) this.active.delete(name);
      if (this.active.size >= MAX_KEYS) return read(() => false);
    }
    const marker = { until: now + MAX_AGE_MS };
    // Explicit fresh checks supersede every older fill, even if the new read fails.
    this.active.set(key, marker);
    const current = () => this.active.get(key) === marker;
    try {
      return await read(current);
    } finally {
      if (current()) this.active.delete(key);
    }
  }
}
