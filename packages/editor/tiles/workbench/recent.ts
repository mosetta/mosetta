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

type TRecentHost = Pick<Window, 'localStorage'> & Partial<Pick<Window, 'dispatchEvent' | 'addEventListener' | 'removeEventListener'>>;

const isEntry = (value: unknown): value is IRecentEntry => typeof value === 'object' && value !== null
  && ((value as IRecentEntry).kind === 'pages' || (value as IRecentEntry).kind === 'prefabs')
  && typeof (value as IRecentEntry).page === 'string' && typeof (value as IRecentEntry).title === 'string'
  && typeof (value as IRecentEntry).at === 'number';

export function readRecent(host: Pick<Window, 'localStorage'>): IRecentEntry[] {
  try {
    const raw = host.localStorage.getItem(RECENT_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter(isEntry).slice(0, RECENT_LIMIT) : [];
  } catch {
    return []; // a document that denies storage, or a list someone mangled by hand
  }
}

export function writeRecent(host: TRecentHost, entries: readonly IRecentEntry[]): void {
  try {
    host.localStorage.setItem(RECENT_KEY, JSON.stringify(entries.slice(0, RECENT_LIMIT)));
  } catch {
    // nothing to do: the list lives for the page only
  }
  try {
    host.dispatchEvent?.(new Event(RECENT_EVENT));
  } catch {
    // a host without events: no reader to tell
  }
}

/** a document just opened goes first; the same page known before moves up */
export function noteRecent(host: TRecentHost, entry: IRecentEntry): IRecentEntry[] {
  const next = [entry, ...readRecent(host).filter((known) => !(known.kind === entry.kind && known.page === entry.page))].slice(0, RECENT_LIMIT);
  writeRecent(host, next);
  return next;
}

/** the entry of a page that is gone, removed; what it was called, for a notice */
export function forgetRecent(host: TRecentHost, doc: { kind: ContentKind; page: string }): IRecentEntry | null {
  const known = readRecent(host).find((entry) => entry.kind === doc.kind && entry.page === doc.page) ?? null;
  if (known) writeRecent(host, readRecent(host).filter((entry) => !(entry.kind === doc.kind && entry.page === doc.page)));
  return known;
}

/** the list as a store: `listener` runs on every write in this window; returns the unsubscribe */
export function subscribeRecent(host: TRecentHost, listener: () => void): () => void {
  host.addEventListener?.(RECENT_EVENT, listener);
  return () => host.removeEventListener?.(RECENT_EVENT, listener);
}
