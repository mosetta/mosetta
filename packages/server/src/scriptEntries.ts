// Script facet entries + the declared BROWSER CLOSURE of a page. The shell emits, into <head>:
//   (1) the LOADER co-located with the ROOT's script facet (`modules/<script-id>/system.js`),
//   (2) one `<script type="systemjs-module">` entry per tree module whose script facet exists,
//   (3) `<link rel="preload" as="script">` per JS-artifact of the page's transitive closure,
//   (4) `<link rel="stylesheet">` per css asset of the closure's entities (cascade: dependency
//       entities' css before the module layer; lazy modules get their css on load).
// All of it comes from the SINGLE entity catalog: a script facet exists = a `_t_script_` entity
// in the catalog, css lives in the entity's assets, the graph is the descriptors' edges.
// Anything unlisted simply emits nothing. No root facet → scriptEntries null: the page cannot
// boot.
import { entityFilePath, artifactPath, resolveClosure, isCssEntityId, isPackageEntityId } from './router/closure';
import type { TDependencyGraph } from './router/closure';

export interface IScriptEntries {
  readonly loaderId: string;
  readonly entryIds: readonly string[];
}

// A catalog entity: a descriptor co-located with its artifact; the aggregate is the provider's
// modules.json; the page's closure slice travels in the envelope (envelope.catalog).
export interface ICatalogEntity {
  readonly id: string;
  readonly reference?: { readonly type?: string };
  readonly assets?: readonly string[];
  readonly dependencies?: readonly string[];
  // SRI hash of the entity's main artifact: <id>.js, or <id>.css for a css entity
  readonly integrity?: string;
}

export type TCatalog = Readonly<Record<string, ICatalogEntity>>;

/** provider's aggregate array OR the envelope's slice map → a single map keyed by id */
export function catalogOf(raw: unknown): TCatalog {
  if (Array.isArray(raw)) {
    const map: Record<string, ICatalogEntity> = {};
    for (const e of raw as ICatalogEntity[]) if (e && typeof e.id === 'string') map[e.id] = e;
    return map;
  }
  return (raw ?? {}) as TCatalog;
}

/** the catalog's edges in closure-graph form (the resolveClosure contract stays unchanged) */
export function graphOf(catalog: TCatalog): TDependencyGraph {
  return Object.fromEntries(Object.entries(catalog).map(([id, e]) => [id, e.dependencies ?? []]));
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
  readonly provider?: unknown;
}

// `page` is opaque JSON everywhere in the server (IPage) — the loose parameter is deliberate
export function collectScriptEntries(page: unknown, catalog: TCatalog): IScriptEntries | null {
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
// IS preloaded (it must be ready when a sibling branch throws), provider-pinned nodes live on a
// foreign origin — no host hints for them (their children without a pin stay on the host).
function collectEagerRefs(doc: ITreeNode): string[] {
  const refs = new Set<string>();
  const walk = (node: ITreeNode, inheritedLazy: boolean): void => {
    const lazy = inheritedLazy || node.lazy === true;
    if (!lazy && typeof node.reference === 'string' && typeof node.provider !== 'string') {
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
export function catalogSlice(page: unknown, catalog: TCatalog): TCatalog {
  const doc = page as ITreeNode;
  const roots = new Set<string>(collectAllRefs(doc));
  for (const ref of [...roots]) {
    const scriptId = scriptFullIdOf(ref);
    if (scriptId && scriptId in catalog) roots.add(scriptId);
  }
  const slice: Record<string, ICatalogEntity> = {};
  for (const id of resolveClosure([...roots], graphOf(catalog))) {
    if (catalog[id]) slice[id] = catalog[id];
  }
  return slice;
}

// css paths of the closure's entities in cascade order (dependencies layer → module layer)
function stylePathsOf(closure: readonly string[], catalog: TCatalog): IBootLink[] {
  const cssOf = (ids: readonly string[]): IBootLink[] => ids.flatMap((id) => (catalog[id]?.assets ?? []).filter((a) => a.endsWith('.css')).map((a) => ({
    path: entityFilePath(id, a),
    integrity: isCssEntityId(id) ? catalog[id]?.integrity : undefined,
  })));
  const seen = new Set<string>();
  return [
    ...cssOf(closure.filter(isPackageEntityId)),
    ...cssOf(closure.filter((id) => !isPackageEntityId(id))),
  ].filter((l) => (seen.has(l.path) ? false : (seen.add(l.path), true)));
}

export function collectBrowserBoot(page: unknown, catalog: TCatalog): IBrowserBoot {
  const doc = page as ITreeNode;
  const scriptEntries = collectScriptEntries(page, catalog);
  const eager = collectEagerRefs(doc);
  const roots = [...eager, ...(scriptEntries ? scriptEntries.entryIds : [])];
  const closure = resolveClosure(roots, graphOf(catalog));
  return {
    scriptEntries,
    preloadPaths: closure.filter((id) => !isCssEntityId(id))
      .map((id) => ({ path: artifactPath(id), integrity: catalog[id]?.integrity })),
    stylePaths: stylePathsOf(closure, catalog),
  };
}
