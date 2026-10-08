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

export function writeRecent(host: Pick<Window, 'localStorage'>, entries: readonly IRecentEntry[]): void {
  try {
    host.localStorage.setItem(RECENT_KEY, JSON.stringify(entries.slice(0, RECENT_LIMIT)));
  } catch {
    // nothing to do: the list lives for the page only
  }
}
