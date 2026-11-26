// Script facet entries + the declared BROWSER CLOSURE of a page. The shell emits, into <head>:
//   (1) the LOADER co-located with the ROOT's script facet (`modules/<script-id>/loader.js`),
//   (2) one `<script type="mosetta-module">` entry per tree module whose script facet exists,
//   (3) `<link rel="preload" as="script">` per JS-artifact of the page's eager transitive closure,
//   (4) `<link rel="stylesheet">` per css asset of the closure's entities (cascade: dependency
//       entities' css before the module layer; lazy modules get their css on load).
// All of it comes from the SINGLE entity catalog: a script facet exists = a `_t_script_` entity
// in the catalog, css lives in the entity's assets, the graph is the descriptors' edges.
// Anything unlisted simply emits nothing. No root facet → scriptEntries null: the page cannot
// boot.
import { entityFilePath, artifactPath, resolveClosure, isCssEntityId, isPackageEntityId } from './router/closure';
import type { TDependencyGraph } from './router/closure';
import { versionedUrl } from '@mosetta/runtime/resolver';

export interface IScriptEntries {
  readonly loaderId: string;
  readonly entryIds: readonly string[];
}

// A catalog entity: a descriptor co-located with its artifact; the aggregate is the provider's
// modules.json; the page's closure slice travels in the envelope (envelope.catalog).
export interface ITileDescriptor {
  readonly id: string;
  readonly reference?: { readonly type?: string };
  readonly assets?: readonly string[];
  readonly dependencies?: readonly string[];
  /** lazy dependencies from dynamic `import()` — loaded on demand via `__meta.import()` */
  readonly lazyDependencies?: readonly string[];
  // SRI hash of the entity's main artifact: <id>.js, or <id>.css for a css entity
  readonly integrity?: string;
  // the key of the CODE SOURCE it is read from (ADR-0070); absent — the host's
  readonly provider?: string;
}

export type TTileDescriptors = Readonly<Record<string, ITileDescriptor>>;

/** provider's aggregate array OR the envelope's slice map → a single map keyed by id */
export function tileDescriptorsOf(raw: unknown): TTileDescriptors {
  if (Array.isArray(raw)) {
    const map: Record<string, ITileDescriptor> = {};
    for (const e of raw as ITileDescriptor[]) if (e && typeof e.id === 'string') map[e.id] = e;
    return map;
  }
  return (raw ?? {}) as TTileDescriptors;
}

/** the catalog's eager edges in closure-graph form (used for preloads and stylesheets) */
export function graphOf(catalog: TTileDescriptors): TDependencyGraph {
  return Object.fromEntries(Object.entries(catalog).map(([id, e]) => [id, e.dependencies ?? []]));
}

/** the catalog's full edges (eager + lazy dynamic-import deps, used for envelope slices & SSR isolates) */
export function fullGraphOf(catalog: TTileDescriptors): TDependencyGraph {
  return Object.fromEntries(Object.entries(catalog).map(([id, e]) => [
    id,
    e.lazyDependencies?.length ? [...(e.dependencies ?? []), ...e.lazyDependencies] : (e.dependencies ?? []),
  ]));
}

// A css entity has no JS artifact; package entities (js and css) form the cascade's
// "dependencies" layer. The predicates are deterministic from the id alone
// (isCssEntityId/isPackageEntityId from closure) — they work even for entities absent from
// the catalog.

// a boot-closure link: store-relative path + SRI (integrity exists for the entity's main
// artifact — js, or css for a css entity; a module's authored css carries no hash)
export interface IBootLink {
  readonly path: string;
  readonly integrity?: string;
}

export interface IBrowserBoot {
  readonly scriptEntries: IScriptEntries | null;
  /** the loader's store-relative path, content-addressed; null without a root script facet */
  readonly loaderPath: string | null;
  /** the entries' store-relative paths, content-addressed — what `<script type="mosetta-module">` loads */
  readonly entryPaths: readonly string[];
  /** the entries with SRI metadata for `<script type="mosetta-module" integrity="...">` */
  readonly entryLinks: readonly IBootLink[];
  readonly preloadPaths: readonly IBootLink[];
  readonly stylePaths: readonly IBootLink[];
}

const TYPE_SEGMENT = /_t_[A-Za-z0-9]+_n_/;

export function scriptFullIdOf(reference: unknown): string | null {
  if (typeof reference !== 'string' || !TYPE_SEGMENT.test(reference)) return null;
  return reference.replace(TYPE_SEGMENT, '_t_script_n_');
}

interface ITreeNode {
  readonly reference?: unknown;
  readonly children?: readonly unknown[];
  readonly fallback?: unknown;
  readonly lazy?: unknown;
}

// `page` is opaque JSON everywhere in the server (IBlueprint) — the loose parameter is deliberate
export function collectScriptEntries(page: unknown, catalog: TTileDescriptors): IScriptEntries | null {
  const doc = page as ITreeNode;
  const loaderId = scriptFullIdOf(doc.reference);
  if (!loaderId || !(loaderId in catalog)) return null;

  const entryIds: string[] = [];
  const seen = new Set<string>();
  const visit = (node: ITreeNode): void => {
    const id = scriptFullIdOf(node.reference);
    if (id && !seen.has(id)) {
      seen.add(id);
      if (id in catalog) entryIds.push(id);
    }
    for (const child of node.children ?? []) visit(child as ITreeNode);
  };
  visit(doc);
  if (typeof doc.fallback === 'string') visit({ reference: doc.fallback });

  return { loaderId, entryIds };
}

// The EAGER tree refs — what the runtime's start() will actually preload: lazy subtrees are
// load-on-demand by definition (same inheritance rule as the runtime's collect), the fallback
// IS preloaded (it must be ready when a sibling branch throws). Where each lies is the catalog's
// (collectBrowserBoot prefixes another source's base).
function collectEagerRefs(doc: ITreeNode): string[] {
  const refs = new Set<string>();
  const walk = (node: ITreeNode, inheritedLazy: boolean): void => {
    const lazy = inheritedLazy || node.lazy === true;
    if (!lazy && typeof node.reference === 'string') {
      refs.add(node.reference);
    }
    for (const child of node.children ?? []) walk(child as ITreeNode, lazy);
  };
  walk(doc, false);
  if (typeof doc.fallback === 'string') refs.add(doc.fallback);
  return [...refs];
}

// ALL tree refs (lazy included) — the basis of the envelope's catalog slice
function collectAllRefs(doc: ITreeNode): string[] {
  const refs = new Set<string>();
  const walk = (node: ITreeNode): void => {
    if (typeof node.reference === 'string') refs.add(node.reference);
    for (const child of node.children ?? []) walk(child as ITreeNode);
  };
  walk(doc);
  if (typeof doc.fallback === 'string') refs.add(doc.fallback);
  return [...refs];
}

/**
 * The envelope's catalog slice: entities of the page's transitive closure — tree modules
 * (lazy and fallback included), their script facets, all dependencies. SSR and the browser
 * handle loading/preload/css with one code path over this structure.
 */
export function mosaicTileSlice(page: unknown, catalog: TTileDescriptors): TTileDescriptors {
  const doc = page as ITreeNode;
  const roots = new Set<string>(collectAllRefs(doc));
  for (const ref of [...roots]) {
    const scriptId = scriptFullIdOf(ref);
    if (scriptId && scriptId in catalog) roots.add(scriptId);
  }
  const slice: Record<string, ITileDescriptor> = {};
  for (const id of resolveClosure([...roots], fullGraphOf(catalog))) {
    if (catalog[id]) slice[id] = catalog[id];
  }
  return slice;
}

/**
 * Where an entity's files are, as a boot link names them: relative to the host's base (the
 * renderer prepends it), or — an entity of another code source (ADR-0070) — at that source's base,
 * absolute. `sources` — the page's table of the other sources (key → public base).
 */
const sourcePrefix = (catalog: TTileDescriptors, sources: Readonly<Record<string, string>>, id: string): string => {
  const key = catalog[id]?.provider;
  return (key && sources[key]) || '';
};

/** a boot link's address: an absolute one as it is, a relative one under the host's base */
export const bootUrl = (base: string, path: string): string => (/^[a-z][a-z0-9+.-]*:/i.test(path) ? path : `${base}${path}`);

// css paths of the closure's entities in cascade order (dependencies layer → module layer)
function stylePathsOf(closure: readonly string[], catalog: TTileDescriptors, sources: Readonly<Record<string, string>>): IBootLink[] {
  const cssOf = (ids: readonly string[]): IBootLink[] => ids.flatMap((id) => (catalog[id]?.assets ?? []).filter((a) => a.endsWith('.css')).map((a) => ({
    // content-addressed by the entity's integrity — the browser loader builds the same url
    path: versionedUrl(`${sourcePrefix(catalog, sources, id)}${entityFilePath(id, a)}`, catalog[id]?.integrity),
    integrity: isCssEntityId(id) ? catalog[id]?.integrity : undefined,
  })));
  const seen = new Set<string>();
  return [
    ...cssOf(closure.filter(isPackageEntityId)),
    ...cssOf(closure.filter((id) => !isPackageEntityId(id))),
  ].filter((l) => (seen.has(l.path) ? false : (seen.add(l.path), true)));
}

export function collectBrowserBoot(page: unknown, catalog: TTileDescriptors, sources: Readonly<Record<string, string>> = {}): IBrowserBoot {
  const at = (id: string, path: string): string => `${sourcePrefix(catalog, sources, id)}${path}`;
  const doc = page as ITreeNode;
  const scriptEntries = collectScriptEntries(page, catalog);
  const eager = collectEagerRefs(doc);
  const roots = [...eager, ...(scriptEntries ? scriptEntries.entryIds : [])];
  const closure = resolveClosure(roots, graphOf(catalog));
  // every url here is CONTENT-ADDRESSED (`?v=<hash>`, see versionedUrl in the runtime resolver):
  // the browser loader derives the same urls from the envelope's catalog slice, so a preload and
  // the script that uses it are one address — and new bytes are always a new address
  const entryLinks: IBootLink[] = (scriptEntries?.entryIds ?? []).map((id) => ({
    path: versionedUrl(at(id, artifactPath(id)), catalog[id]?.integrity),
    integrity: catalog[id]?.integrity,
  }));
  return {
    scriptEntries,
    loaderPath: scriptEntries ? versionedUrl(at(scriptEntries.loaderId, `modules/${scriptEntries.loaderId}/loader.js`), catalog[scriptEntries.loaderId]?.integrity) : null,
    entryPaths: entryLinks.map((l) => l.path),
    entryLinks,
    preloadPaths: closure.filter((id) => !isCssEntityId(id))
      .map((id) => ({ path: versionedUrl(at(id, artifactPath(id)), catalog[id]?.integrity), integrity: catalog[id]?.integrity })),
    stylePaths: stylePathsOf(closure, catalog, sources),
  };
}
