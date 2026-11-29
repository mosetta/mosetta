/**
 * Count-bounded least-recently-used cache backed by insertion-ordered Map iteration.
 * `get()` promotes hits; `set()` evicts the oldest entry once `maxEntries` is exceeded.
 */
export class LruCache<TKey, TValue> {
  private readonly entries = new Map<TKey, TValue>();

  constructor(private readonly maxEntries: number) {}

  get size(): number {
    return this.entries.size;
  }

  has(key: TKey): boolean {
    return this.entries.has(key);
  }

  peek(key: TKey): TValue | undefined {
    return this.entries.get(key);
  }

  get(key: TKey): TValue | undefined {
    const hit = this.entries.get(key);
    if (hit === undefined && !this.entries.has(key)) return undefined;
    this.entries.delete(key);
    this.entries.set(key, hit as TValue);
    return hit;
  }

  set(key: TKey, value: TValue): void {
    this.entries.delete(key);
    this.entries.set(key, value);
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
  }

  delete(key: TKey): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}

/**
 * Byte-budgeted least-recently-used cache for immutable JSON documents and rendered pages.
 * Oversized entries (> half the budget) are skipped rather than evicting the entire cache.
 */
export class ByteBudgetCache<TKey, TValue> {
  private readonly entries = new Map<TKey, { readonly value: TValue; readonly bytes: number }>();

  private currentBytes = 0;

  constructor(private readonly maxBytes: number) {}

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.currentBytes;
  }

  has(key: TKey): boolean {
    return this.entries.has(key);
  }

  peek(key: TKey): TValue | undefined {
    return this.entries.get(key)?.value;
  }

  get(key: TKey): TValue | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit.value;
  }

  set(key: TKey, value: TValue, bytes: number): boolean {
    if (bytes > this.maxBytes / 2) return false;
    const previous = this.entries.get(key);
    if (previous) {
      this.currentBytes -= previous.bytes;
      this.entries.delete(key);
    }
    this.entries.set(key, { value, bytes });
    this.currentBytes += bytes;
    while (this.currentBytes > this.maxBytes) {
      const next = this.entries.entries().next();
      if (next.done) break;
      const [oldest, entry] = next.value;
      this.entries.delete(oldest);
      this.currentBytes -= entry.bytes;
    }
    return true;
  }

  clear(): void {
    this.entries.clear();
    this.currentBytes = 0;
  }
}
