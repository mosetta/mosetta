export interface IRecentTelemetryQuery {
  readonly query: string;
  readonly usedAt: string;
}

export interface IKeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const TELEMETRY_RECENTS_STORAGE_KEY = 'mosetta-telemetry-recents';
const MAX_RECENT_QUERIES = 30;

/**
 * Browser storage adapter managing deduplicated, capped recent telemetry queries (newest first).
 */
export class RecentQueriesStore {
  constructor(
    private readonly storage: IKeyValueStorage | null = RecentQueriesStore.defaultStorage(),
    private readonly maxEntries = MAX_RECENT_QUERIES,
  ) {}

  /** Collapse redundant whitespace when normalizing a telemetry query string. */
  static normalize(raw: string): string {
    return raw.trim().replace(/\s+/g, ' ');
  }

  /** Resolve `window.localStorage` safely when running in a browser realm. */
  static defaultStorage(): IKeyValueStorage | null {
    if (typeof window === 'undefined') return null;
    try {
      return window.localStorage ?? null;
    } catch {
      // fallback: storage access is blocked (e.g. restricted iframe or privacy mode).
      return null;
    }
  }

  /** Load deduplicated recent telemetry queries (newest first) from storage. */
  load(): IRecentTelemetryQuery[] {
    if (!this.storage) return [];
    const parsed = this.readRawEntries();
    if (!parsed) return [];
    return this.parseEntries(parsed);
  }

  /**
   * Record a telemetry query into storage, deduplicating any previous occurrence by moving it
   * to the top with the current timestamp and capping the list at `maxEntries`.
   */
  record(rawQuery: string, nowMs = Date.now()): IRecentTelemetryQuery[] {
    const query = RecentQueriesStore.normalize(rawQuery);
    const existing = this.load();
    if (!query) return existing;
    const next: IRecentTelemetryQuery[] = [
      { query, usedAt: new Date(nowMs).toISOString() },
      ...existing.filter((item) => item.query !== query),
    ].slice(0, this.maxEntries);
    this.save(next);
    return next;
  }

  /** Remove one saved query from recents and persist the updated list. */
  remove(queryToRemove: string): IRecentTelemetryQuery[] {
    const target = RecentQueriesStore.normalize(queryToRemove);
    const next = this.load().filter((item) => item.query !== target);
    this.save(next);
    return next;
  }

  /** Clear all saved recent queries from storage. */
  clear(): IRecentTelemetryQuery[] {
    if (this.storage) {
      try {
        this.storage.removeItem(TELEMETRY_RECENTS_STORAGE_KEY);
      } catch {
        // safe: storage removal failure in private browsing does not affect in-memory UI state.
      }
    }
    return [];
  }

  private readRawEntries(): unknown[] | null {
    if (!this.storage) return null;
    try {
      const raw = this.storage.getItem(TELEMETRY_RECENTS_STORAGE_KEY);
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      // fallback: corrupted or unreadable storage payload resets to empty recents list.
      return null;
    }
  }

  private parseEntries(parsed: readonly unknown[]): IRecentTelemetryQuery[] {
    const seen = new Set<string>();
    const out: IRecentTelemetryQuery[] = [];
    for (const item of parsed) {
      const entry = this.parseEntry(item, seen);
      if (!entry) continue;
      out.push(entry);
      if (out.length >= this.maxEntries) break;
    }
    return out;
  }

  private parseEntry(item: unknown, seen: Set<string>): IRecentTelemetryQuery | null {
    if (!item || typeof item !== 'object') return null;
    const rec = item as { query?: unknown; usedAt?: unknown };
    if (typeof rec.query !== 'string' || typeof rec.usedAt !== 'string') return null;
    const query = RecentQueriesStore.normalize(rec.query);
    if (!query || seen.has(query)) return null;
    seen.add(query);
    return { query, usedAt: rec.usedAt };
  }

  private save(items: readonly IRecentTelemetryQuery[]): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(TELEMETRY_RECENTS_STORAGE_KEY, JSON.stringify(items.slice(0, this.maxEntries)));
    } catch {
      // safe: quota exceeded or private browsing cannot persist recents; keep UI responsive.
    }
  }
}

/** @deprecated Use RecentQueriesStore.normalize(raw) instead. */
export function normalizeRecentQuery(raw: string): string {
  return RecentQueriesStore.normalize(raw);
}

/** @deprecated Use new RecentQueriesStore(storage).load() instead. */
export function loadRecentQueries(storage: IKeyValueStorage | null = RecentQueriesStore.defaultStorage()): IRecentTelemetryQuery[] {
  return new RecentQueriesStore(storage).load();
}

/** @deprecated Use new RecentQueriesStore(storage).record(rawQuery, nowMs) instead. */
export function recordRecentQuery(
  rawQuery: string,
  storage: IKeyValueStorage | null = RecentQueriesStore.defaultStorage(),
  nowMs = Date.now(),
): IRecentTelemetryQuery[] {
  return new RecentQueriesStore(storage).record(rawQuery, nowMs);
}

/** @deprecated Use new RecentQueriesStore(storage).remove(queryToRemove) instead. */
export function removeRecentQuery(
  queryToRemove: string,
  storage: IKeyValueStorage | null = RecentQueriesStore.defaultStorage(),
): IRecentTelemetryQuery[] {
  return new RecentQueriesStore(storage).remove(queryToRemove);
}

/** @deprecated Use new RecentQueriesStore(storage).clear() instead. */
export function clearRecentQueries(storage: IKeyValueStorage | null = RecentQueriesStore.defaultStorage()): IRecentTelemetryQuery[] {
  return new RecentQueriesStore(storage).clear();
}
