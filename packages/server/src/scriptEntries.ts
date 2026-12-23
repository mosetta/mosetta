// Script facet entries + the declared BROWSER CLOSURE of a page. The shell emits, into <head>:
//   (1) the LOADER co-located with the ROOT's script facet (`<pkg>@<ver>/<tile>/loader.js`),
//   (2) one `<script type="mosetta-module">` entry per tree module whose script facet exists,
//   (3) `<link rel="preload" as="script">` per JS-artifact of the page's eager transitive closure,
//   (4) `<link rel="stylesheet">` per css asset of the closure's entities (cascade: dependency
//       entities' css before the module layer; lazy modules get their css on load).
// All of it comes from the SINGLE entity catalog: a script facet exists = a `<pkg>@<ver>/<tile>/script` entity
// in the catalog, css lives in the entity's assets, the graph is the descriptors' edges.
// Anything unlisted simply emits nothing. No root facet → scriptEntries null: the page cannot
// boot.
import type { IVariantSlotSwitch, IExtensionSlotTarget, TExtensionSlotMap } from '@mosetta/core/internal';
import { entityFilePath, artifactPath, walkClosure, isCssEntityId, isPackageEntityId } from './router/closure';
import type { TDependencyGraph } from './router/closure';
import { depCdnPath, formatTileId, parseBlueprintRef } from '@mosetta/runtime/naming';
import { versionedUrl } from '@mosetta/runtime/resolver';

export interface IScriptEntries {
  readonly loaderId: string;
  readonly entryIds: readonly string[];
}

// A catalog entity: a descriptor co-located with its artifact; the aggregate is the provider's
// Three-tier catalog (`index.json` + `<pkg>@<ver>/manifest.json`); the page's closure slice travels in the envelope (envelope.catalog).
export interface ITileDescriptor {
  readonly id: string;
  readonly reference?: { readonly type?: string };
  readonly assets?: readonly string[];
  readonly dependencies?: readonly string[];
  /** lazy dependencies from dynamic `import()` — loaded on demand via `__meta.import()` */
  readonly lazyDependencies?: readonly string[];
  // SRI hash of the entity's main artifact: <id>.js, or <id>.css for a css entity
  readonly integrity?: string;
  // the key of the CODE SOURCE it is read from; absent — the host's
  readonly provider?: string;
  /** Named UI extension slots this tile renders via `<ExtensionSlot>`. */
  readonly definesSlots?: readonly string[];
  /** Target UI extension slot this guest tile attaches to. */
  readonly extendsSlot?: IExtensionSlotTarget;
  /** True when this tile requires per-visitor headers/cookies during SSR (disables shared HTML caching). */
  readonly private?: boolean;
  readonly variantSlotSwitch?: IVariantSlotSwitch;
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

/** Map `depCdnPath(id)` -> stored catalog ID so alias edges resolve to the stored catalog key. */
export function byDepCdnOf(catalog: TTileDescriptors): ReadonlyMap<string, string> {
  const byCdn = new Map<string, string>();
  for (const id of Object.keys(catalog)) {
    const cdn = depCdnPath(id);
    if (cdn && !byCdn.has(cdn)) byCdn.set(cdn, id);
  }
  return byCdn;
}

function resolveCatalogEdges(
  deps: readonly string[] | undefined,
  catalog: TTileDescriptors,
  byCdn: () => ReadonlyMap<string, string>,
): readonly string[] {
  if (!deps?.length) return [];
  return deps.map((dep) => {
    if (dep in catalog) return dep;
    const cdn = depCdnPath(dep);
    return (cdn && byCdn().get(cdn)) ?? dep;
  });
}

// Only unresolved package aliases require an index of the whole catalog.
function lazyCdnIndex(catalog: TTileDescriptors): () => ReadonlyMap<string, string> {
  let index: ReadonlyMap<string, string> | undefined;
  return () => index ??= byDepCdnOf(catalog);
}

function edgesOf(catalog: TTileDescriptors, includeLazy: boolean): (id: string) => readonly string[] {
  const byCdn = lazyCdnIndex(catalog);
  return (id) => {
    const entity = Object.hasOwn(catalog, id) ? catalog[id] : undefined;
    const eager = resolveCatalogEdges(entity?.dependencies, catalog, byCdn);
    return includeLazy && entity?.lazyDependencies?.length
      ? [...eager, ...resolveCatalogEdges(entity.lazyDependencies, catalog, byCdn)]
      : eager;
  };
}

/** the catalog's eager edges in closure-graph form (used for preloads and stylesheets) */
export function graphOf(catalog: TTileDescriptors): TDependencyGraph {
  const edges = edgesOf(catalog, false);
  return Object.fromEntries(Object.keys(catalog).map(id => [id, edges(id)]));
}

/** the catalog's full edges (eager + lazy dynamic-import deps, used for envelope slices & SSR isolates) */
export function fullGraphOf(catalog: TTileDescriptors): TDependencyGraph {
  const edges = edgesOf(catalog, true);
  return Object.fromEntries(Object.keys(catalog).map(id => [id, edges(id)]));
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

export function scriptFullIdOf(reference: unknown): string | null {
  if (typeof reference !== 'string') return null;
  const parsed = parseBlueprintRef(reference);
  if (!parsed || parsed.version === 'live' || parsed.facet === 'prefab' || parsed.facet === 'distribution') return null;
  return formatTileId({ ...parsed, facet: 'script' });
}

function canonicalTileRef(reference: unknown): string | null {
  if (typeof reference !== 'string') return null;
  const parsed = parseBlueprintRef(reference);
  return parsed ? formatTileId(parsed) : reference;
}

interface ITreeNode {
  readonly reference?: unknown;
  readonly children?: readonly unknown[];
  readonly fallback?: unknown;
  readonly lazy?: unknown;
  readonly extensions?: TExtensionSlotMap;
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
    const ref = !lazy ? canonicalTileRef(node.reference) : null;
    if (ref) refs.add(ref);
    for (const child of node.children ?? []) walk(child as ITreeNode, lazy);
  };
  walk(doc, false);
  const fb = canonicalTileRef(doc.fallback);
  if (fb) refs.add(fb);
  for (const entries of Object.values(doc.extensions ?? {})) {
    for (const entry of entries ?? []) {
      const ref = canonicalTileRef(entry?.reference);
      if (ref) refs.add(ref);
    }
  }
  return [...refs];
}

// ALL tree refs (lazy included) — the basis of the envelope's catalog slice
function collectAllRefs(doc: ITreeNode): string[] {
  const refs = new Set<string>();
  const walk = (node: ITreeNode): void => {
    const ref = canonicalTileRef(node.reference);
    if (ref) refs.add(ref);
    for (const child of node.children ?? []) walk(child as ITreeNode);
  };
  walk(doc);
  const fb = canonicalTileRef(doc.fallback);
  if (fb) refs.add(fb);
  for (const entries of Object.values(doc.extensions ?? {})) {
    for (const entry of entries ?? []) {
      const ref = canonicalTileRef(entry?.reference);
      if (ref) refs.add(ref);
    }
  }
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
  for (const id of walkClosure([...roots], edgesOf(catalog, true))) {
    if (catalog[id]) slice[id] = catalog[id];
  }
  return slice;
}

/**
 * Where an entity's files are, as a boot link names them: relative to the host's base (the
 * renderer prepends it), or — an entity of another code source — at that source's base,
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
  const closure = walkClosure(roots, edgesOf(catalog, false));
  // every url here is CONTENT-ADDRESSED (`?v=<hash>`, see versionedUrl in the runtime resolver):
  // the browser loader derives the same urls from the envelope's catalog slice, so a preload and
  // the script that uses it are one address — and new bytes are always a new address
  const entryLinks: IBootLink[] = (scriptEntries?.entryIds ?? []).map((id) => ({
    path: versionedUrl(at(id, artifactPath(id)), catalog[id]?.integrity),
    integrity: catalog[id]?.integrity,
  }));
  return {
    scriptEntries,
    loaderPath: scriptEntries ? versionedUrl(at(scriptEntries.loaderId, entityFilePath(scriptEntries.loaderId, 'loader.js')), catalog[scriptEntries.loaderId]?.integrity) : null,
    entryPaths: entryLinks.map((l) => l.path),
    entryLinks,
    preloadPaths: closure.filter((id) => !isCssEntityId(id))
      .map((id) => ({ path: versionedUrl(at(id, artifactPath(id)), catalog[id]?.integrity), integrity: catalog[id]?.integrity })),
    stylePaths: stylePathsOf(closure, catalog, sources),
  };
}
