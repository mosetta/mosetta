// The workbench's ADDRESS: pure bidirectional codec between URLs and workbench views/tabs.
import { Errors } from '@mosetta/core';
import type { ContentKind } from '@mosetta/content';

export const OPEN_PARAM = 'open';
export const SCOPE_PARAM = 'scope';
export const DRAFT_PARAM = 'draft';
export const REVISION_PARAM = 'rev';
/** the tree column's width (px) for the document in front — a preference of this document */
export const TREE_PARAM = 'tree';
/** the editor tool open over the document in front, and the tool's own state */
export const TOOL_PARAM = 'tool';
export const TOOL_STATE_PARAM = 'tool-state';
/** the tabs of the editor, remembered by this browser tab while the author is away in a list */
export const TABS_MEMORY_KEY = 'mosetta-workbench-tabs';
/** the address segment of the tile palettes view: `/workbench/palettes` */
export const DISTRIBUTIONS_SEGMENT = 'palettes';
/** the address segment of the site's addresses: `/workbench/api` */
export const API_SEGMENT = 'api';
export const SCOPES_SEGMENT = 'scopes';
export const PEOPLE_SEGMENT = 'people';
export const ROLES_SEGMENT = 'roles';
export const TELEMETRY_SEGMENT = 'telemetry';
/** the address segment of the assistant's room: `/workbench/assistant` */
export const STUDIO_SEGMENT = 'assistant';
/** the name under a list that opens a new item of it — never an item's own name */
export const NEW_ITEM = 'new';

/** an editor tool open over a document: which, and what the tool says of itself */
export interface IToolAddress {
  readonly tool: string;
  readonly state: string | null;
}

/** one document a tab shows: a page's (or a prefab's) draft, or one of its revisions */
export interface IOpenDoc {
  readonly kind: ContentKind;
  /** the page's (or prefab's) storage name */
  readonly page: string;
  readonly draftId?: string;
  readonly revision?: number;
}

export type TWorkbenchView
  = | { readonly view: 'home' }
  | { readonly view: 'list'; readonly kind: ContentKind }
  | ({ readonly view: 'editor' } & IOpenDoc)
  | { readonly view: 'distributions'; readonly adding?: boolean }
  | { readonly view: 'studio' }
  | { readonly view: 'scopes'; readonly scopeId?: string }
  | { readonly view: 'people'; readonly personId?: string }
  | { readonly view: 'roles'; readonly roleId?: string }
  | { readonly view: 'telemetry'; readonly sub?: 'events' | 'metrics' | 'catalog' }
  | { readonly view: 'api'; readonly address?: string };

/** what the editor's address says: the document in front, every open tab, the tree's width, the tool open */
export interface IEditorAddress {
  readonly doc: IOpenDoc;
  readonly open: readonly IOpenDoc[];
  readonly tree: number | null;
  readonly tool: IToolAddress | null;
}

const KIND_SEGMENT: Record<ContentKind, string> = { pages: 'pages', prefabs: 'prefabs' };
const ENTRY_SEPARATOR = '~';
const FIELD_SEPARATOR = '__';
const PREFAB_ENTRY_PREFIX = 'prefab.';
const REVISION_RE = /^r\.([1-9]\d{0,8})$/;
const REST_TAIL_RE = /\/\{\.\.\.[^}]*\}$/;
const KNOWN_WORKBENCH_SECTIONS = new Set<string>([
  'pages', 'prefabs', DISTRIBUTIONS_SEGMENT, API_SEGMENT, SCOPES_SEGMENT,
  PEOPLE_SEGMENT, ROLES_SEGMENT, TELEMETRY_SEGMENT, STUDIO_SEGMENT,
]);

function segmentsOf(pathname: string): string[] {
  return pathname.split('/').filter(Boolean).map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      // fallback: malformed percent-encoding keeps the raw path segment intact
      return segment;
    }
  });
}

function encodedSuffix(value: string | undefined): string {
  return value ? `/${encodeURIComponent(value)}` : '';
}

const SIMPLE_SECTION_PARSERS: Readonly<Record<string, (page: string | undefined) => TWorkbenchView | null>> = {
  [DISTRIBUTIONS_SEGMENT]: (page) => (!page ? { view: 'distributions' } : page === NEW_ITEM ? { view: 'distributions', adding: true } : null),
  [STUDIO_SEGMENT]: (page) => (!page ? { view: 'studio' } : null),
  [API_SEGMENT]: (page) => (page ? { view: 'api', address: page } : { view: 'api' }),
  [SCOPES_SEGMENT]: (page) => (page ? { view: 'scopes', scopeId: page } : { view: 'scopes' }),
  [PEOPLE_SEGMENT]: (page) => (page ? { view: 'people', personId: page } : { view: 'people' }),
  [ROLES_SEGMENT]: (page) => (page ? { view: 'roles', roleId: page } : { view: 'roles' }),
  [TELEMETRY_SEGMENT]: (page) => (!page ? { view: 'telemetry' } : (page === 'events' || page === 'metrics' || page === 'catalog') ? { view: 'telemetry', sub: page } : null),
};

function parseSimpleSection(section: string, page: string | undefined): TWorkbenchView | null {
  return SIMPLE_SECTION_PARSERS[section]?.(page) ?? null;
}

function editorVersionQuery(doc: IOpenDoc): Record<string, string> {
  if (doc.draftId !== undefined) return { [DRAFT_PARAM]: doc.draftId };
  if (doc.revision !== undefined) return { [REVISION_PARAM]: String(doc.revision) };
  return {};
}

function sectionPathOf(root: string, view: Exclude<TWorkbenchView, { view: 'home' | 'list' | 'editor' }>): string {
  switch (view.view) {
    case 'distributions': return `${root}/${DISTRIBUTIONS_SEGMENT}${view.adding ? `/${NEW_ITEM}` : ''}`;
    case 'studio': return `${root}/${STUDIO_SEGMENT}`;
    case 'api': return `${root}/${API_SEGMENT}${encodedSuffix(view.address)}`;
    case 'scopes': return `${root}/${SCOPES_SEGMENT}${encodedSuffix(view.scopeId)}`;
    case 'people': return `${root}/${PEOPLE_SEGMENT}${encodedSuffix(view.personId)}`;
    case 'roles': return `${root}/${ROLES_SEGMENT}${encodedSuffix(view.roleId)}`;
    case 'telemetry': return `${root}/${TELEMETRY_SEGMENT}${view.sub ? `/${view.sub}` : ''}`;
    default: return Errors.assertNever(view);
  }
}

/** Pure bidirectional codec between workbench URLs, views, and open-tab query strings. */
export class WorkbenchAddress {
  /** Preserve selected resource context across navigation without changing document ownership. */
  static scopeHref(href: string, scopeId: string): string {
    const url = new URL(href, 'https://workbench.invalid');
    if (scopeId === 'common') url.searchParams.delete(SCOPE_PARAM);
    else url.searchParams.set(SCOPE_PARAM, scopeId);
    return `${url.pathname}${url.search}${url.hash}`;
  }

  static sameDoc(a: IOpenDoc, b: IOpenDoc): boolean {
    return a.kind === b.kind && a.page === b.page && a.draftId === b.draftId && a.revision === b.revision;
  }

  static isUnversioned(doc: IOpenDoc): boolean {
    return doc.draftId === undefined && doc.revision === undefined;
  }

  static kindOfSegment(segment: string): ContentKind | null {
    return (Object.entries(KIND_SEGMENT).find(([, s]) => s === segment)?.[0] as ContentKind | undefined) ?? null;
  }

  /** Computes the literal workbench base path (e.g. `/workbench`) from a route pattern or pathname. */
  static basePathOf(pattern: string | null, pathname: string): string {
    if (pattern) {
      const literal: string[] = [];
      for (const segment of segmentsOf(pattern.replace(REST_TAIL_RE, ''))) {
        if (segment.startsWith('{')) break;
        if (literal.length > 0 && KNOWN_WORKBENCH_SECTIONS.has(segment)) break;
        literal.push(segment);
      }
      return `/${literal.join('/')}`;
    }
    const [first] = segmentsOf(pathname);
    return first ? `/${first}` : '/';
  }

  /** Formats the pathname and version query parameters for a workbench view. */
  static pathOfView(base: string, view: TWorkbenchView): { pathname: string; version: Record<string, string> } {
    const root = base === '/' ? '' : base;
    if (view.view === 'home') return { pathname: root || '/', version: {} };
    if (view.view === 'list') return { pathname: `${root}/${KIND_SEGMENT[view.kind]}`, version: {} };
    if (view.view === 'editor') {
      return { pathname: `${root}/${KIND_SEGMENT[view.kind]}/${encodeURIComponent(view.page)}`, version: editorVersionQuery(view) };
    }
    return { pathname: sectionPathOf(root, view), version: {} };
  }

  /** Serializes open versioned tabs into the `?open=` parameter value, or null when none. */
  static serializeOpenDocs(docs: readonly IOpenDoc[]): string | null {
    const entries = docs.filter((doc) => !WorkbenchAddress.isUnversioned(doc));
    if (entries.length === 0) return null;
    return entries
      .map((doc) => [
        doc.kind === 'prefabs' ? `${PREFAB_ENTRY_PREFIX}${doc.page}` : doc.page,
        doc.revision !== undefined ? `r.${doc.revision}` : doc.draftId,
      ].join(FIELD_SEPARATOR))
      .join(ENTRY_SEPARATOR);
  }

  /** Parses `?open=` entries, silently dropping malformed tokens. */
  static parseOpenDocs(value: string | null): IOpenDoc[] {
    if (!value) return [];
    return value.split(ENTRY_SEPARATOR).flatMap((entry): IOpenDoc[] => {
      const [named, held, ...rest] = entry.split(FIELD_SEPARATOR);
      if (!named || !held || rest.length !== 0) return [];
      const prefab = named.startsWith(PREFAB_ENTRY_PREFIX);
      const page = prefab ? named.slice(PREFAB_ENTRY_PREFIX.length) : named;
      if (!page) return [];
      const revision = REVISION_RE.exec(held);
      if (!revision && held.includes('.')) return [];
      return [{ kind: prefab ? 'prefabs' : 'pages', page, ...(revision ? { revision: Number(revision[1]) } : { draftId: held }) }];
    });
  }

  /** Resolves a pathname + query relative to `base` into a workbench view (defaults to `home`). */
  static parseWorkbenchPath(pathname: string, base: string, query: URLSearchParams): TWorkbenchView {
    const baseSegments = segmentsOf(base);
    const segments = segmentsOf(pathname);
    if (baseSegments.some((segment, i) => segments[i] !== segment)) return { view: 'home' };
    const [section, page, ...rest] = segments.slice(baseSegments.length);
    if (!section || rest.length > 0) return { view: 'home' };
    const simple = parseSimpleSection(section, page);
    if (simple) return simple;
    const kind = WorkbenchAddress.kindOfSegment(section);
    if (!kind) return { view: 'home' };
    if (!page) return { view: 'list', kind };
    const draftId = query.get(DRAFT_PARAM);
    const rev = query.get(REVISION_PARAM);
    const revision = rev !== null && /^[1-9]\d{0,8}$/.test(rev) ? Number(rev) : null;
    return { view: 'editor', kind, page, ...(draftId ? { draftId } : revision !== null ? { revision } : {}) };
  }

  /** Parses an editor location into its front doc, open tabs, tree width, and active tool. */
  static parseEditorAddress(pathname: string, base: string, query: URLSearchParams): IEditorAddress | null {
    const view = WorkbenchAddress.parseWorkbenchPath(pathname, base, query);
    if (view.view !== 'editor') return null;
    const { view: _view, ...doc } = view;
    const tool = query.get(TOOL_PARAM);
    const rawTree = query.get(TREE_PARAM);
    const width = rawTree === null ? NaN : Number(rawTree);
    return {
      doc,
      open: WorkbenchAddress.parseOpenDocs(query.get(OPEN_PARAM)),
      tree: Number.isInteger(width) && width > 0 ? width : null,
      tool: tool ? { tool, state: query.get(TOOL_STATE_PARAM) || null } : null,
    };
  }
}

/** @deprecated Use WorkbenchAddress.scopeHref(...) instead. */
export function scopeHref(href: string, scopeId: string): string {
  return WorkbenchAddress.scopeHref(href, scopeId);
}

/** @deprecated Use WorkbenchAddress.sameDoc(...) instead. */
export function sameDoc(a: IOpenDoc, b: IOpenDoc): boolean {
  return WorkbenchAddress.sameDoc(a, b);
}

/** @deprecated Use WorkbenchAddress.isUnversioned(...) instead. */
export function isUnversioned(doc: IOpenDoc): boolean {
  return WorkbenchAddress.isUnversioned(doc);
}

/** @deprecated Use WorkbenchAddress.kindOfSegment(...) instead. */
export function kindOfSegment(segment: string): ContentKind | null {
  return WorkbenchAddress.kindOfSegment(segment);
}

/** @deprecated Use WorkbenchAddress.basePathOf(...) instead. */
export function basePathOf(pattern: string | null, pathname: string): string {
  return WorkbenchAddress.basePathOf(pattern, pathname);
}

/** @deprecated Use WorkbenchAddress.pathOfView(...) instead. */
export function pathOfView(base: string, view: TWorkbenchView): { pathname: string; version: Record<string, string> } {
  return WorkbenchAddress.pathOfView(base, view);
}

/** @deprecated Use WorkbenchAddress.serializeOpenDocs(...) instead. */
export function serializeOpenDocs(docs: readonly IOpenDoc[]): string | null {
  return WorkbenchAddress.serializeOpenDocs(docs);
}

/** @deprecated Use WorkbenchAddress.parseOpenDocs(...) instead. */
export function parseOpenDocs(value: string | null): IOpenDoc[] {
  return WorkbenchAddress.parseOpenDocs(value);
}

/** @deprecated Use WorkbenchAddress.parseWorkbenchPath(...) instead. */
export function parseWorkbenchPath(pathname: string, base: string, query: URLSearchParams): TWorkbenchView {
  return WorkbenchAddress.parseWorkbenchPath(pathname, base, query);
}

/** @deprecated Use WorkbenchAddress.parseEditorAddress(...) instead. */
export function parseEditorAddress(pathname: string, base: string, query: URLSearchParams): IEditorAddress | null {
  return WorkbenchAddress.parseEditorAddress(pathname, base, query);
}
