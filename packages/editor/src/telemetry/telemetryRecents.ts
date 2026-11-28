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

function defaultStorage(): IKeyValueStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function normalizeRecentQuery(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

/** Load deduplicated recent telemetry queries (newest first) from localStorage. */
export function loadRecentQueries(storage: IKeyValueStorage | null = defaultStorage()): IRecentTelemetryQuery[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(TELEMETRY_RECENTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: IRecentTelemetryQuery[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as { query?: unknown; usedAt?: unknown };
      if (typeof rec.query !== 'string' || typeof rec.usedAt !== 'string') continue;
      const query = normalizeRecentQuery(rec.query);
      if (!query || seen.has(query)) continue;
      seen.add(query);
      out.push({ query, usedAt: rec.usedAt });
      if (out.length >= MAX_RECENT_QUERIES) break;
    }
    return out;
  } catch {
    return [];
  }
}

function saveRecentQueries(items: readonly IRecentTelemetryQuery[], storage: IKeyValueStorage | null): void {
  if (!storage) return;
  try {
    storage.setItem(TELEMETRY_RECENTS_STORAGE_KEY, JSON.stringify(items.slice(0, MAX_RECENT_QUERIES)));
  } catch {
    // Quota exceeded or private browsing — ignore cleanly.
  }
}

/**
 * Record a telemetry query into localStorage, deduplicating any previous occurrence by moving it
 * to the top with the current timestamp and capping the list at 30 entries.
 */
export function recordRecentQuery(
  rawQuery: string,
  storage: IKeyValueStorage | null = defaultStorage(),
  nowMs = Date.now(),
): IRecentTelemetryQuery[] {
  const query = normalizeRecentQuery(rawQuery);
  const existing = loadRecentQueries(storage);
  if (!query) return existing;
  const next: IRecentTelemetryQuery[] = [
    { query, usedAt: new Date(nowMs).toISOString() },
    ...existing.filter((item) => item.query !== query),
  ].slice(0, MAX_RECENT_QUERIES);
  saveRecentQueries(next, storage);
  return next;
}

/** Remove one saved query from recents. */
export function removeRecentQuery(
  queryToRemove: string,
  storage: IKeyValueStorage | null = defaultStorage(),
): IRecentTelemetryQuery[] {
  const target = normalizeRecentQuery(queryToRemove);
  const next = loadRecentQueries(storage).filter((item) => item.query !== target);
  saveRecentQueries(next, storage);
  return next;
}

/** Clear all saved recent queries. */
export function clearRecentQueries(storage: IKeyValueStorage | null = defaultStorage()): IRecentTelemetryQuery[] {
  if (storage) {
    try {
      storage.removeItem(TELEMETRY_RECENTS_STORAGE_KEY);
    } catch {
      // ignore storage failure
    }
  }
  return [];
}
