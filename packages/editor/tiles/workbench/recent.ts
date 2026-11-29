// The RECENT list of the sidebar: the last pages and prefabs opened in this browser — a
// convenience of this browser (localStorage), never content, newest first, a few at most.
import type { ContentKind } from '@mosetta/content';

export interface IRecentEntry {
  readonly kind: ContentKind;
  /** the page's (or prefab's) storage name — what opens it */
  readonly page: string;
  /** the words shown: the route, or the prefab's name */
  readonly title: string;
  readonly at: number;
}

export const RECENT_LIMIT = 8;
const RECENT_KEY = 'mosetta-workbench-recent';
/** the window event a write raises: the sidebar (another block) re-reads on it */
export const RECENT_EVENT = 'mosetta-workbench-recent';

export type TRecentHost = Pick<Window, 'localStorage'> & Partial<Pick<Window, 'dispatchEvent' | 'addEventListener' | 'removeEventListener'>>;

const isEntry = (value: unknown): value is IRecentEntry => typeof value === 'object' && value !== null
  && ((value as IRecentEntry).kind === 'pages' || (value as IRecentEntry).kind === 'prefabs')
  && typeof (value as IRecentEntry).page === 'string' && typeof (value as IRecentEntry).title === 'string'
  && typeof (value as IRecentEntry).at === 'number';

/** Stores and broadcasts recently opened pages and prefabs in browser localStorage. */
export class RecentDocumentsStore {
  static read(host: Pick<Window, 'localStorage'>): IRecentEntry[] {
    try {
      const raw = host.localStorage.getItem(RECENT_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter(isEntry).slice(0, RECENT_LIMIT) : [];
    } catch {
      // fallback: storage denied or corrupted JSON degrades to an empty recent list
      return [];
    }
  }

  static write(host: TRecentHost, entries: readonly IRecentEntry[]): void {
    try {
      host.localStorage.setItem(RECENT_KEY, JSON.stringify(entries.slice(0, RECENT_LIMIT)));
    } catch {
      // safe: storage denied or quota exceeded; recent list stays ephemeral for this page
    }
    try {
      host.dispatchEvent?.(new Event(RECENT_EVENT));
    } catch {
      // safe: minimal host without Event/dispatchEvent has no sibling listeners to notify
    }
  }

  /** Moves a just-opened document to the front of the recent list. */
  static note(host: TRecentHost, entry: IRecentEntry): IRecentEntry[] {
    const next = [entry, ...RecentDocumentsStore.read(host).filter((known) => !(known.kind === entry.kind && known.page === entry.page))].slice(0, RECENT_LIMIT);
    RecentDocumentsStore.write(host, next);
    return next;
  }

  /** Removes a deleted page or prefab from the recent list and returns the removed entry, if any. */
  static forget(host: TRecentHost, doc: { kind: ContentKind; page: string }): IRecentEntry | null {
    const current = RecentDocumentsStore.read(host);
    const known = current.find((entry) => entry.kind === doc.kind && entry.page === doc.page) ?? null;
    if (known) RecentDocumentsStore.write(host, current.filter((entry) => !(entry.kind === doc.kind && entry.page === doc.page)));
    return known;
  }

  /** Subscribes `listener` to recent-list updates on `host`; returns the unsubscribe callback. */
  static subscribe(host: TRecentHost, listener: () => void): () => void {
    host.addEventListener?.(RECENT_EVENT, listener);
    return () => host.removeEventListener?.(RECENT_EVENT, listener);
  }
}

/** @deprecated Use RecentDocumentsStore.read(...) instead. */
export function readRecent(host: Pick<Window, 'localStorage'>): IRecentEntry[] {
  return RecentDocumentsStore.read(host);
}

/** @deprecated Use RecentDocumentsStore.write(...) instead. */
export function writeRecent(host: TRecentHost, entries: readonly IRecentEntry[]): void {
  RecentDocumentsStore.write(host, entries);
}

/** @deprecated Use RecentDocumentsStore.note(...) instead. */
export function noteRecent(host: TRecentHost, entry: IRecentEntry): IRecentEntry[] {
  return RecentDocumentsStore.note(host, entry);
}

/** @deprecated Use RecentDocumentsStore.forget(...) instead. */
export function forgetRecent(host: TRecentHost, doc: { kind: ContentKind; page: string }): IRecentEntry | null {
  return RecentDocumentsStore.forget(host, doc);
}

/** @deprecated Use RecentDocumentsStore.subscribe(...) instead. */
export function subscribeRecent(host: TRecentHost, listener: () => void): () => void {
  return RecentDocumentsStore.subscribe(host, listener);
}
