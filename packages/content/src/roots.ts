// The project's ROOTS: what every published page and prefab needs of the code, kept
// beside the generation marker as `roots.json`. A page's entry names its root module (the ssr
// engine follows it) and the modules its nodes reference where the server renders them; a
// prefab's entry names the modules of its blocks. The site isolate is composed with the closure
// of their union — the code of the published site, and nothing else — so a block the site uses
// is in place before the first visit. Written by every publish and deletion; a store that keeps
// no such file (dev) derives it from the live revisions when asked.
//
// A HINT, not a contract: a module missing from it (a library's prefab, a stale file) is learned
// by recomposition at the first visit — a render never depends on the file being right.
import { formatTileId, parseBlueprintRef } from '@mosetta/core/naming';
import type { TContentKind } from './model';
import { endpointEntryOf, isEndpointDoc, parseEndpointEntry } from './endpoints';
import type { IEndpointEntry } from './endpoints';
import { unitOf } from './units';
import { variantHintsOf } from './variantSlots';
import type { IVariantHints } from './variantSlots';
export { variantTilesOf } from './variantSlots';

export const ROOTS_PATH = 'roots.json';

export interface IRootsEntry {
  /** a page's root module (a prefab has none of its own on a page) */
  readonly root?: string;
  /** the component modules (and fallbacks) its server-rendered nodes reference */
  readonly refs: readonly string[];
  /**
   * an ADDRESS of the site, not a page (endpoints.ts): its route and what answers there — what the
   * runner matches a request to before the site is asked. No module of it is the site's to compose
   */
  readonly endpoint?: IEndpointEntry;
  /** True when the page/prefab contains a `private: true` tile or carries a manual `private: true` override. */
  readonly private?: boolean;
  /** Server-rendered prefab references embedded in this page or prefab. */
  readonly prefabs?: readonly string[];
}

export interface IRootsEntryOptions {
  /** Canonical component ID to variant setting key. */
  readonly variantTiles?: ReadonlyMap<string, string>;
  /** Canonical tile IDs (with or without `/component` facet) marked `private: true` in the catalog. */
  readonly privateTiles?: ReadonlySet<string>;
  /** Published prefab names (or `<namespace>/<name>` keys) known to contain a `private: true` tile. */
  readonly privatePrefabs?: ReadonlySet<string>;
}

export interface IBlueprintManifest {
  readonly v: 1;
  readonly pages: Readonly<Record<string, IRootsEntry>>;
  readonly prefabs: Readonly<Record<string, IRootsEntry>>;
}

export const EMPTY_ROOTS: IBlueprintManifest = { v: 1, pages: {}, prefabs: {} };

interface INodeLike {
  readonly reference?: unknown;
  readonly fallback?: unknown;
  readonly ssr?: unknown;
  readonly lazy?: unknown;
  readonly children?: readonly INodeLike[];
}

/** a module a render links: a component (prefab references are expanded, never linked) */
const isLinkable = (ref: unknown): ref is string => {
  if (typeof ref !== 'string') return false;
  const parsed = parseBlueprintRef(ref);
  return parsed !== null && parsed.facet === 'component' && parsed.version !== 'live';
};

/**
 * The modules a subtree needs where the server renders it — the rule the server's closure
 * follows: a branch marked `ssr: false` or a lazy one is the browser's.
 */
function serverRefsOf(node: INodeLike, refs: Set<string>): void {
  if (node.ssr === false || node.lazy === true) return;
  if (isLinkable(node.reference)) refs.add(node.reference);
  if (isLinkable(node.fallback)) refs.add(node.fallback);
  for (const child of node.children ?? []) serverRefsOf(child, refs);
}

/** Collect canonical tile IDs for all catalog descriptors marked `private: true`. */
export function privateTileIdsOf(
  descriptors: readonly { readonly id: string; readonly private?: boolean }[],
): Set<string> {
  const out = new Set<string>();
  for (const desc of descriptors) {
    if (desc.private !== true) continue;
    out.add(desc.id);
    const parsed = parseBlueprintRef(desc.id);
    if (parsed) out.add(formatTileId(parsed));
  }
  return out;
}

function isPrivateTileRef(ref: string, privateTiles: ReadonlySet<string>): boolean {
  if (privateTiles.has(ref)) return true;
  const parsed = parseBlueprintRef(ref);
  return parsed !== null && privateTiles.has(formatTileId(parsed));
}

function collectServerPrefabRefs(node: INodeLike, prefabs: Set<string>): void {
  if (node.ssr === false || node.lazy === true) return;
  if (typeof node.reference === 'string' && unitOf(node.reference) !== null) prefabs.add(node.reference);
  for (const child of node.children ?? []) collectServerPrefabRefs(child, prefabs);
}

function hasPrivateTile(
  root: string | undefined,
  refs: readonly string[],
  privateTiles: ReadonlySet<string> | undefined,
): boolean {
  if (!privateTiles || privateTiles.size === 0) return false;
  return Boolean(root && isPrivateTileRef(root, privateTiles)) || refs.some((ref) => isPrivateTileRef(ref, privateTiles));
}

function hasPrivatePrefabInRefs(
  prefabRefs: readonly string[],
  privatePrefabs: ReadonlySet<string> | undefined,
): boolean {
  if (!privatePrefabs || privatePrefabs.size === 0) return false;
  for (const ref of prefabRefs) {
    const unit = unitOf(ref);
    if (unit && (privatePrefabs.has(unit.name) || privatePrefabs.has(`${unit.namespace}/${unit.name}`))) return true;
  }
  return false;
}

/** Extracts the local prefab name from `<ns>@live/<name>/prefab` or `<ns>/<name>/prefab` (optionally scoped to `namespace`). */
export function prefabNameOfRef(ref: string, namespace?: string | null): string | null {
  const unit = unitOf(ref);
  if (unit) return !namespace || unit.namespace === namespace ? unit.name : null;
  if (!ref.endsWith('/prefab')) return null;
  const parts = ref.slice(0, -'/prefab'.length).split('/');
  const pkgLen = parts[0]?.startsWith('@') ? 2 : 1;
  if (parts.length <= pkgLen) return null;
  const pkg = parts.slice(0, pkgLen).join('/');
  const name = parts.slice(pkgLen).join('/');
  return pkg && name && (!namespace || pkg === namespace) ? name : null;
}

function embeddedPrefabRefsOf(raw: Record<string, unknown>): readonly string[] {
  const fields = raw.prefabs === undefined ? ['refs', 'variantPrefabs'] : ['prefabs', 'refs'];
  return fields.flatMap((field) => (
    Array.isArray(raw[field]) ? raw[field].filter((item): item is string => typeof item === 'string') : []
  ));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function isDirectPrivate(record: Record<string, unknown>, check?: (candidate: unknown) => boolean): boolean {
  return record.private === true || Boolean(check?.(record));
}

/** True if `entry` is private directly or transitively embeds a private prefab in `prefabs`. */
export function isEntryTransitivelyPrivate(
  entry: unknown,
  prefabs: Readonly<Record<string, unknown>>,
  options?: { readonly namespace?: string | null; readonly isEntryPrivate?: (candidate: unknown) => boolean },
): boolean {
  const root = asRecord(entry);
  if (!root) return false;
  if (isDirectPrivate(root, options?.isEntryPrivate)) return true;
  const queue = [...embeddedPrefabRefsOf(root)];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const name = prefabNameOfRef(queue.pop()!, options?.namespace);
    if (!name || visited.has(name)) continue;
    visited.add(name);
    const candidate = asRecord(prefabs[name]);
    if (!candidate) continue;
    if (isDirectPrivate(candidate, options?.isEntryPrivate)) return true;
    queue.push(...embeddedPrefabRefsOf(candidate));
  }
  return false;
}

function prefabRootsEntryOf(doc: unknown, options?: IRootsEntryOptions): IRootsEntry {
  const refs = new Set<string>();
  const prefabs = new Set<string>();
  const root = (doc as { root?: INodeLike } | null)?.root;
  for (const child of root?.children ?? []) {
    serverRefsOf(child, refs);
    collectServerPrefabRefs(child, prefabs);
  }
  if (root && isLinkable(root.fallback)) refs.add(root.fallback);
  const sorted = [...refs].sort();
  const sortedPrefabs = [...prefabs].sort();
  const isPrivate = hasPrivateTile(undefined, sorted, options?.privateTiles)
    || hasPrivatePrefabInRefs(sortedPrefabs, options?.privatePrefabs);
  return { refs: sorted, ...(sortedPrefabs.length ? { prefabs: sortedPrefabs } : {}), ...(isPrivate ? { private: true } : {}) };
}

function pageRootsEntryOf(doc: unknown, options?: IRootsEntryOptions): IRootsEntry {
  if (isEndpointDoc(doc)) {
    const endpoint = endpointEntryOf(doc);
    return { refs: [], ...(endpoint ? { endpoint } : {}) };
  }
  const refs = new Set<string>();
  const prefabs = new Set<string>();
  const page = (doc ?? {}) as INodeLike;
  const root = isLinkable(page.reference) ? page.reference : undefined;
  if (page.ssr === true) {
    serverRefsOf(page, refs);
    collectServerPrefabRefs(page, prefabs);
  } else if (isLinkable(page.fallback)) refs.add(page.fallback);
  const sorted = [...refs].sort();
  const sortedPrefabs = [...prefabs].sort();
  const isPrivate = (doc as { private?: unknown } | null)?.private === true
    || hasPrivateTile(root, sorted, options?.privateTiles)
    || hasPrivatePrefabInRefs(sortedPrefabs, options?.privatePrefabs);
  return { ...(root ? { root } : {}), refs: sorted, ...(sortedPrefabs.length ? { prefabs: sortedPrefabs } : {}), ...(isPrivate ? { private: true } : {}) };
}

/**
 * The entry of one published document: a page's root and, when the page renders on the server
 * (`ssr: true` on its root), the modules of its tree; a prefab's blocks (it renders within a page,
 * so whatever page it lands in decides whether the server renders — its blocks are named either way).
 */
export function rootsEntryOf(kind: TContentKind, doc: unknown, options?: IRootsEntryOptions): IRootsEntry & IVariantHints {
  const entry = kind === 'prefabs' ? prefabRootsEntryOf(doc, options) : pageRootsEntryOf(doc, options);
  if (!options?.variantTiles || entry.endpoint) return entry;
  const node = kind === 'prefabs' ? (doc as { root?: INodeLike } | null)?.root : doc as INodeLike;
  return { ...entry, ...variantHintsOf(node, options.variantTiles) };
}

/** the file with one entity's entry set (or removed, `entry` null) */
export function withRootsEntry(
  ...args: [file: IBlueprintManifest, kind: TContentKind, name: string, entry: IRootsEntry | null]
): IBlueprintManifest {
  const [file, kind, name, entry] = args;
  const own = { ...file[kind] };
  if (entry) own[name] = entry;
  else delete own[name];
  return { ...file, [kind]: own };
}

/** a file as read — tolerant: anything malformed is no entry, never a failure */
export function parseRoots(raw: unknown): IBlueprintManifest {
  if (!raw || typeof raw !== 'object') return EMPTY_ROOTS;
  const section = (value: unknown): Record<string, IRootsEntry> => {
    const out: Record<string, IRootsEntry> = {};
    if (!value || typeof value !== 'object') return out;
    for (const [name, entry] of Object.entries(value as Record<string, unknown>)) {
      const e = entry as { root?: unknown; refs?: unknown; prefabs?: unknown; endpoint?: unknown; private?: unknown } | null;
      if (!e || !Array.isArray(e.refs)) continue;
      const endpoint = e.endpoint === undefined ? null : parseEndpointEntry(e.endpoint);
      const prefabs = Array.isArray(e.prefabs)
        ? e.prefabs.filter((ref): ref is string => typeof ref === 'string' && unitOf(ref) !== null)
        : [];
      out[name] = {
        ...(isLinkable(e.root) ? { root: e.root } : {}),
        refs: e.refs.filter(isLinkable),
        ...(prefabs.length ? { prefabs } : {}),
        ...(endpoint ? { endpoint } : {}),
        ...(e.private === true ? { private: true } : {}),
      };
    }
    return out;
  };
  const file = raw as { pages?: unknown; prefabs?: unknown };
  return { v: 1, pages: section(file.pages), prefabs: section(file.prefabs) };
}

/** every module the published site names: the roots and the references, once each */
export function referencesOfRoots(file: IBlueprintManifest): string[] {
  const all = new Set<string>();
  for (const entry of [...Object.values(file.pages), ...Object.values(file.prefabs)]) {
    if (entry.root) all.add(entry.root);
    for (const ref of entry.refs) all.add(ref);
  }
  return [...all].sort();
}

/** the site's addresses as the runner serves them: by name, each with its route */
export function endpointsOfRoots(file: IBlueprintManifest): { readonly name: string; readonly entry: IEndpointEntry }[] {
  return Object.entries(file.pages)
    .filter(([, entry]) => entry.endpoint !== undefined)
    .map(([name, entry]) => ({ name, entry: entry.endpoint! }));
}
