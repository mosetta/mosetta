// The workbench's ADDRESS: pure functions between a URL and what the workbench shows.
//
//   /workbench                      → Home
//   /workbench/pages                → the pages, as a tree of routes
//   /workbench/prefabs              → the prefabs
//   /workbench/pages/<page>         → the editor, this page in front — `?draft=<id>` names the
//                                     draft being edited, `?rev=<n>` the revision being inspected
//   /workbench/prefabs/<name>       → the same for a prefab
//   ?open=<page>__<draft>~<page>__r.<n>~prefab.<name>__<draft>
//                                   → EVERY open tab, in order (the one in front included), so a
//                                     reload — or the same link on another machine — brings the
//                                     same tabs back. A page's STORAGE NAME is its id here: the
//                                     route is what the screen shows, the name is what stays put.
//   ?tree=<px>                      → how wide the tree column is for the document in front: a
//                                     prefab wants a wide outline, a page a narrow one
//   ?tool=<id>&tool-state=<text>    → the editor tool open over the document in front (ADR-0062)
//                                     and what of it is open — the tool's own words
//   /workbench/palettes             → the tile palettes the blocks come from (ADR-0059)
//   /workbench/api                  → the site's ADDRESSES: routes that answer with server code —
//                                     a webhook, a feed, an assistant's connector (MCP) — as cards
//   /workbench/api/<address>        → one address, its settings to change; `/workbench/api/new`
//                                     a new one
//   /workbench/palettes/new         → adding a palette from another site, its server running there
//                                     (ADR-0090)
//   /workbench/assistant            → the assistant's own room: the conversation beside a stage
//                                     showing its work (ADR-0084)
//
// The workbench is THREE pages (ADR-0051 §4): Home under `/workbench/{...rest}`, a list under
// `/workbench/{kind}`, the editor under `/workbench/{kind}/{name}` — the base is a pattern without
// its parameters, so a project that puts its editor elsewhere keeps working.
import type { ContentKind } from '@mosetta/content';

export const OPEN_PARAM = 'open';
export const SCOPE_PARAM = 'scope';

/** Preserve selected resource context across navigation without changing document ownership. */
export function scopeHref(href: string, scopeId: string): string {
  const url = new URL(href, 'https://workbench.invalid');
  if (scopeId === 'common') url.searchParams.delete(SCOPE_PARAM);
  else url.searchParams.set(SCOPE_PARAM, scopeId);
  return `${url.pathname}${url.search}${url.hash}`;
}
export const DRAFT_PARAM = 'draft';
export const REVISION_PARAM = 'rev';
/** the tree column's width (px) for the document in front — a preference of this document */
export const TREE_PARAM = 'tree';
/** the editor tool open over the document in front, and the tool's own state */
export const TOOL_PARAM = 'tool';
export const TOOL_STATE_PARAM = 'tool-state';

/** an editor tool open over a document: which, and what the tool says of itself */
export interface IToolAddress {
  readonly tool: string;
  readonly state: string | null;
}

const KIND_SEGMENT: Record<ContentKind, string> = { pages: 'pages', prefabs: 'prefabs' };
const ENTRY_SEPARATOR = '~';
const FIELD_SEPARATOR = '__';
const PREFAB_ENTRY_PREFIX = 'prefab.';
/** a revision in the draft's place: `r.3` — a draft id never holds a dot */
const REVISION_RE = /^r\.([1-9]\d{0,8})$/;
const REST_TAIL_RE = /\/\{\.\.\.[^}]*\}$/;
/** the tabs of the editor, remembered by this browser tab while the author is away in a list */
export const TABS_MEMORY_KEY = 'mosetta-workbench-tabs';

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
  // the distributions the blocks come from (ADR-0059) — the list page shows them; adding one from
  // another site (ADR-0090) — the editor page does
  | { readonly view: 'distributions'; readonly adding?: boolean }
  // the assistant's room (ADR-0084) — the shell shows it in the page's place
  | { readonly view: 'studio' }
  | { readonly view: 'scopes'; readonly scopeId?: string }
  | { readonly view: 'people'; readonly personId?: string }
  | { readonly view: 'roles'; readonly roleId?: string }
  | { readonly view: 'telemetry'; readonly sub?: 'events' | 'metrics' | 'catalog' }
  // the site's addresses (its API) — the list page shows them; one address — the editor page does
  | { readonly view: 'api'; readonly address?: string };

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

/** the name under a list that opens a new item of it (an address of the API, a palette from another site) — never an item's own name */
export const NEW_ITEM = 'new';

/** what the editor's address says: the document in front, every open tab, the tree's width, the tool open */
export interface IEditorAddress {
  readonly doc: IOpenDoc;
  readonly open: readonly IOpenDoc[];
  readonly tree: number | null;
  readonly tool: IToolAddress | null;
}

export function sameDoc(a: IOpenDoc, b: IOpenDoc): boolean {
  return a.kind === b.kind && a.page === b.page && a.draftId === b.draftId && a.revision === b.revision;
}

/** a document named by the path alone — the version to show is still to be decided */
export const isUnversioned = (doc: IOpenDoc): boolean => doc.draftId === undefined && doc.revision === undefined;

export const kindOfSegment = (segment: string): ContentKind | null => (
  Object.entries(KIND_SEGMENT).find(([, s]) => s === segment)?.[0] as ContentKind | undefined
) ?? null;

/** the path split the way the router reads it: decoded segments, empty ones dropped */
function segmentsOf(pathname: string): string[] {
  return pathname.split('/').filter(Boolean).map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  });
}

const KNOWN_WORKBENCH_SECTIONS = new Set<string>([
  'pages',
  'prefabs',
  DISTRIBUTIONS_SEGMENT,
  API_SEGMENT,
  SCOPES_SEGMENT,
  PEOPLE_SEGMENT,
  ROLES_SEGMENT,
  TELEMETRY_SEGMENT,
  STUDIO_SEGMENT,
]);

/**
 * Where the workbench lives: the page's pattern minus its parameters and static workbench section
 * segments — `/workbench` for `/workbench/{...rest}`, `/workbench/{kind}`, `/workbench/{kind}/{name}`,
 * and static section pages like `/workbench/telemetry/events` alike. Without a pattern (a realm the
 * server did not stamp), the first segment of the path serves — `/workbench` for `/workbench/pages/home`.
 */
export function basePathOf(pattern: string | null, pathname: string): string {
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

/** the path (with the version query) of a view — the `open` parameter is added by the caller */
export function pathOfView(base: string, view: TWorkbenchView): { pathname: string; version: Record<string, string> } {
  const root = base === '/' ? '' : base;
  if (view.view === 'home') return { pathname: root || '/', version: {} };
  if (view.view === 'list') return { pathname: `${root}/${KIND_SEGMENT[view.kind]}`, version: {} };
  if (view.view === 'distributions') return { pathname: `${root}/${DISTRIBUTIONS_SEGMENT}${view.adding ? `/${NEW_ITEM}` : ''}`, version: {} };
  if (view.view === 'studio') return { pathname: `${root}/${STUDIO_SEGMENT}`, version: {} };
  if (view.view === 'api') return { pathname: `${root}/${API_SEGMENT}${view.address ? `/${encodeURIComponent(view.address)}` : ''}`, version: {} };
  if (view.view === 'scopes') return { pathname: `${root}/${SCOPES_SEGMENT}${view.scopeId ? `/${encodeURIComponent(view.scopeId)}` : ''}`, version: {} };
  if (view.view === 'people') return { pathname: `${root}/${PEOPLE_SEGMENT}${view.personId ? `/${encodeURIComponent(view.personId)}` : ''}`, version: {} };
  if (view.view === 'roles') return { pathname: `${root}/${ROLES_SEGMENT}${view.roleId ? `/${encodeURIComponent(view.roleId)}` : ''}`, version: {} };
  if (view.view === 'telemetry') return { pathname: `${root}/${TELEMETRY_SEGMENT}${view.sub ? `/${view.sub}` : ''}`, version: {} };
  const version: Record<string, string> = view.draftId !== undefined
    ? { [DRAFT_PARAM]: view.draftId }
    : view.revision !== undefined ? { [REVISION_PARAM]: String(view.revision) } : {};
  return { pathname: `${root}/${KIND_SEGMENT[view.kind]}/${encodeURIComponent(view.page)}`, version };
}

/** `page__draft~…`, or null when nothing is open (the parameter leaves the address) */
export function serializeOpenDocs(docs: readonly IOpenDoc[]): string | null {
  const entries = docs.filter((doc) => !isUnversioned(doc));
  if (entries.length === 0) return null;
  return entries
    .map((doc) => [
      doc.kind === 'prefabs' ? `${PREFAB_ENTRY_PREFIX}${doc.page}` : doc.page,
      doc.revision !== undefined ? `r.${doc.revision}` : doc.draftId,
    ].join(FIELD_SEPARATOR))
    .join(ENTRY_SEPARATOR);
}

/** tolerant of hand-mangled addresses: a malformed entry is dropped, the rest survive */
export function parseOpenDocs(value: string | null): IOpenDoc[] {
  if (!value) return [];
  return value.split(ENTRY_SEPARATOR).flatMap((entry): IOpenDoc[] => {
    const [named, held, ...rest] = entry.split(FIELD_SEPARATOR);
    if (!named || !held || rest.length !== 0) return [];
    const prefab = named.startsWith(PREFAB_ENTRY_PREFIX);
    const page = prefab ? named.slice(PREFAB_ENTRY_PREFIX.length) : named;
    if (!page) return [];
    const revision = REVISION_RE.exec(held);
    // a draft id never holds a dot: `r.0`, `r.x` are neither
    if (!revision && held.includes('.')) return [];
    return [{
      kind: prefab ? 'prefabs' : 'pages',
      page,
      ...(revision ? { revision: Number(revision[1]) } : { draftId: held }),
    }];
  });
}

/** the view a location names; an address outside the base, or one that names nothing known, is Home */
export function parseWorkbenchPath(pathname: string, base: string, query: URLSearchParams): TWorkbenchView {
  const baseSegments = segmentsOf(base);
  const segments = segmentsOf(pathname);
  if (baseSegments.some((segment, i) => segments[i] !== segment)) return { view: 'home' };
  const [section, page, ...rest] = segments.slice(baseSegments.length);
  if (!section) return { view: 'home' };
  if (section === DISTRIBUTIONS_SEGMENT && !page) return { view: 'distributions' };
  if (section === DISTRIBUTIONS_SEGMENT && page === NEW_ITEM && rest.length === 0) return { view: 'distributions', adding: true };
  if (section === STUDIO_SEGMENT && !page) return { view: 'studio' };
  if (section === API_SEGMENT && rest.length === 0) return page ? { view: 'api', address: page } : { view: 'api' };
  if (section === SCOPES_SEGMENT && rest.length === 0) return page ? { view: 'scopes', scopeId: page } : { view: 'scopes' };
  if (section === PEOPLE_SEGMENT && rest.length === 0) return page ? { view: 'people', personId: page } : { view: 'people' };
  if (section === ROLES_SEGMENT && rest.length === 0) return page ? { view: 'roles', roleId: page } : { view: 'roles' };
  if (section === TELEMETRY_SEGMENT && rest.length === 0) {
    if (!page) return { view: 'telemetry' };
    if (page === 'events' || page === 'metrics' || page === 'catalog') return { view: 'telemetry', sub: page };
  }
  const kind = kindOfSegment(section);
  if (!kind || rest.length > 0) return { view: 'home' };
  if (!page) return { view: 'list', kind };
  const draftId = query.get(DRAFT_PARAM);
  const rev = query.get(REVISION_PARAM);
  const revision = rev !== null && /^[1-9]\d{0,8}$/.test(rev) ? Number(rev) : null;
  return {
    view: 'editor',
    kind,
    page,
    ...(draftId ? { draftId } : revision !== null ? { revision } : {}),
  };
}

/** the tree's width named by a query, or null */
const treeOf = (query: URLSearchParams): number | null => {
  const raw = query.get(TREE_PARAM);
  const width = raw === null ? NaN : Number(raw);
  return Number.isInteger(width) && width > 0 ? width : null;
};

/** the editor's address at a location — null when the location is not the editor's */
export function parseEditorAddress(pathname: string, base: string, query: URLSearchParams): IEditorAddress | null {
  const view = parseWorkbenchPath(pathname, base, query);
  if (view.view !== 'editor') return null;
  const { view: _view, ...doc } = view;
  const tool = query.get(TOOL_PARAM);
  return {
    doc,
    open: parseOpenDocs(query.get(OPEN_PARAM)),
    tree: treeOf(query),
    tool: tool ? { tool, state: query.get(TOOL_STATE_PARAM) || null } : null,
  };
}
