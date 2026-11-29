// Browser storage persistence and document/label helpers for the workbench editor workspace.
import type { ContentKind, IPageDoc } from '@mosetta/content';
import type { IPageListEntry } from '../content/contentCommon';
import { TABS_MEMORY_KEY, WorkbenchAddress } from './workbenchAddress';
import type { IOpenDoc } from './workbenchAddress';

/** Which column shows the tree — a preference of this browser, not content. */
export const TREE_SHOWN_KEY = 'mosetta-workbench-tree';
/** The tree's width per document (`kind/page` → px) — this browser's, the address carries the front one. */
export const TREE_WIDTHS_KEY = 'mosetta-workbench-tree-widths';
export const TREE_WIDTH_DEFAULT = 280;
export const TREE_WIDTH_MIN = 180;
export const TREE_WIDTH_MAX = 1200;

/** Encapsulates browser localStorage/sessionStorage preferences and pure tab-label helpers for the workspace. */
export class WorkspaceStorage {
  constructor(private readonly host: Pick<Window, 'localStorage' | 'sessionStorage'>) {}

  /** A width the tree column can take: an integer between bounds, or null. */
  static treeWidthOf(value: string | number | null | undefined): number | null {
    const width = typeof value === 'string' ? Number(value) : value;
    if (width === null || width === undefined || !Number.isInteger(width)) return null;
    return width >= TREE_WIDTH_MIN && width <= TREE_WIDTH_MAX ? width : null;
  }

  /** The version to show when the address names the page alone. */
  static defaultVersionOf(entry: IPageListEntry): IOpenDoc | null {
    const doc = { kind: 'pages' as ContentKind, page: entry.name };
    if (entry.meta.live != null) return { ...doc, revision: entry.meta.live };
    const newest = [...entry.drafts].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    return newest ? { ...doc, draftId: newest.id } : null;
  }

  /** The tab's words: the route (or prefab's name) and the version it shows. */
  static tabLabelOf(doc: IOpenDoc, page: IPageDoc | null): { title: string; label: string } {
    const title = doc.kind === 'prefabs' ? doc.page : page?.pattern ?? doc.page;
    const version = doc.revision !== undefined
      ? `r${doc.revision}`
      : doc.draftId !== undefined ? page?.title ?? doc.draftId.slice(0, 8) : '';
    return { title, label: version ? `${title} · ${version}` : title };
  }

  /** The document a session shows, in the address's shape. */
  static docOfSession(held: { kind: ContentKind; pageName: string | null; draftId: string | null; revision: number | null }): IOpenDoc {
    return {
      kind: held.kind,
      page: held.pageName ?? '',
      ...(held.draftId !== null ? { draftId: held.draftId } : held.revision !== null ? { revision: held.revision } : {}),
    };
  }

  /** A width/tool map key: the document, whichever version of it is open. */
  static docKeyOf(doc: IOpenDoc): string {
    return `${doc.kind}/${doc.page}`;
  }

  readWidths(): Map<string, number> {
    try {
      const parsed: unknown = JSON.parse(this.host.localStorage.getItem(TREE_WIDTHS_KEY) ?? '{}');
      const widths = new Map<string, number>();
      if (parsed && typeof parsed === 'object') {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          const width = WorkspaceStorage.treeWidthOf(typeof value === 'number' ? value : null);
          if (width !== null) widths.set(key, width);
        }
      }
      return widths;
    } catch {
      // fallback: denied or corrupt localStorage resets per-document tree widths to defaults
      return new Map();
    }
  }

  writeWidths(widths: ReadonlyMap<string, number>): void {
    try {
      this.host.localStorage.setItem(TREE_WIDTHS_KEY, JSON.stringify(Object.fromEntries(widths)));
    } catch {
      // safe: storage denied; tree widths remain in memory for the current session
    }
  }

  readFlag(key: string, fallback: boolean): boolean {
    try {
      const raw = this.host.localStorage.getItem(key);
      return raw === null ? fallback : raw === '1';
    } catch {
      // fallback: storage denied returns the caller's default preference
      return fallback;
    }
  }

  writeFlag(key: string, value: boolean): void {
    try {
      this.host.localStorage.setItem(key, value ? '1' : '0');
    } catch {
      // safe: storage denied; flag remains in memory for the current session
    }
  }

  /** The tabs this browser tab remembers, for a return from a list without `?open=`. */
  readRememberedTabs(): IOpenDoc[] {
    try {
      return WorkbenchAddress.parseOpenDocs(this.host.sessionStorage.getItem(TABS_MEMORY_KEY));
    } catch {
      // fallback: denied sessionStorage restores no remembered tabs
      return [];
    }
  }

  rememberTabs(open: string | null): void {
    try {
      if (open === null) this.host.sessionStorage.removeItem(TABS_MEMORY_KEY);
      else this.host.sessionStorage.setItem(TABS_MEMORY_KEY, open);
    } catch {
      // safe: storage denied; open tabs stay persisted in the URL query string
    }
  }
}

/** @deprecated Use WorkspaceStorage.treeWidthOf(...) instead. */
export function treeWidthOf(value: string | number | null | undefined): number | null {
  return WorkspaceStorage.treeWidthOf(value);
}

/** @deprecated Use WorkspaceStorage.defaultVersionOf(...) instead. */
export function defaultVersionOf(entry: IPageListEntry): IOpenDoc | null {
  return WorkspaceStorage.defaultVersionOf(entry);
}

/** @deprecated Use WorkspaceStorage.tabLabelOf(...) instead. */
export function tabLabelOf(doc: IOpenDoc, page: IPageDoc | null): { title: string; label: string } {
  return WorkspaceStorage.tabLabelOf(doc, page);
}
