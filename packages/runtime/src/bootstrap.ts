// mosetta bootstrap — the browser start of a page. Deliberately
// package-agnostic — it knows nothing about react/di/etc. It only: (1) installs the dependency
// resolve hook from the app node's version settings — an IDEMPOTENT prolog, because
// the loader artifact runs it too, (2) System.imports every module referenced by
// the embedded page tree — each from ITS OWN provider (multi-provider), and (3) RETURNS
// `{ rootEl, tree, holder }` — mounting is the caller's business (`@mosetta/react/start`
// for the react default; a custom script facet brings its own).
//
// The HOST DISTRIBUTIVE ROOT is data: the shell stamps `hostBase` into the pageContent envelope
// at render time (the STORED doc stays environment-agnostic). Absent → resolved relative to the
// page's own URL ('.'), which covers SSG/static hosting where the page sits at the provider root.
import { installResolver, versionedUrl } from './resolver.js';
import { createModuleLoader } from './moduleLoader.js';

const HOLDER = '__mosettaModules__';
const PAGE_BOOT = '__mosettaPageBoot__';
const STARTED = '__mosettaStarted__';

interface IPageNode {
  reference?: string;
  provider?: string;
  lazy?: boolean;
  children?: IPageNode[];
}

export interface ICatalogEntity {
  id?: string;
  assets?: string[];
  dependencies?: string[];
  /** SRI of the entity's main artifact — also its content address (versionedUrl) */
  integrity?: string;
}

export interface IPageTree extends IPageNode {
  fallback?: string;
  providers?: Record<string, string>;
  settings?: { versions?: unknown };
  // stamped by the SSR shell at render time; absent in SSG (relative hosting)
  hostBase?: string;
  // slice of the unified catalog: entities of the page's transitive closure — from it the
  // runtime handles loading/css with the same structure the server shell uses
  catalog?: Record<string, ICatalogEntity>;
}

export interface IModule {
  reference: string;
  module?: { Component?: unknown } & Record<string, unknown>;
  error?: Error;
}

export interface IModulesHolder {
  getModule(ref: string): IModule | undefined;
  loadModule(ref: string, providerBase?: string): Promise<IModule>;
  /**
   * Make the realm ready for ANOTHER page's tree (a client-side move, ADR-0051): its catalog
   * slice joins the realm's (content addresses and SRI for its artifacts, like the first page's),
   * the css of its eager closure is injected and AWAITED, every eager module and the fallback are
   * loaded. After it, swapping the tree in renders without a missing module.
   */
  prepare(tree: IPageTree): Promise<void>;
}

export interface IStartResult {
  rootEl: HTMLElement;
  tree: IPageTree;
  holder: IModulesHolder;
}

const withSlash = (u: string): string => (u.endsWith('/') ? u : u + '/');

/**
 * The resolver PROLOG: read the `#pageContent` envelope, derive the host base and
 * install the version resolver on the global System. Idempotent — the loader artifact executes it
 * before any entry resolves, and `start()` reuses the cached result: several script facets on one
 * page bootstrap once. `#pageContent` sits ABOVE the loader in head, so it is always parsed by
 * the time any caller runs.
 */
export function installResolverFromPage(): { tree: IPageTree; base: string; catalog: Record<string, ICatalogEntity> } {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const g = globalThis as any;
  if (g[PAGE_BOOT]) return g[PAGE_BOOT];
  const el = document.getElementById('pageContent');
  if (!el) throw new Error('[mosetta] #pageContent not found');
  const tree = JSON.parse(el.textContent ?? '') as IPageTree;

  // host distributive root: stamped by the shell (`hostBase`), or the page's own directory —
  // SSG serves the page at the provider root, so '.' resolves to it (|| — an empty stamp means
  // "relative hosting" too)
  const base = withSlash(new URL(tree.hostBase || '.', location.href).href);

  // version alignment (singleton/pin) is DATA from the app node's settings — not baked in here.
  // Artifact urls are content-addressed by the page's catalog slice (see versionedUrl): the same
  // hashes the shell put on its preload links, so a preload and its use are one address. The
  // slice is the REALM's catalog from here on: a later page's slice joins it (prepare), and the
  // resolver reads it live
  const catalog: Record<string, ICatalogEntity> = { ...(tree.catalog ?? {}) };
  installResolver(g.System, { base, config: tree.settings && tree.settings.versions, integrityOf: (id: string) => catalog[id]?.integrity });
  g[PAGE_BOOT] = { tree, base, catalog };
  return g[PAGE_BOOT];
}

// Walk the tree → fill `acc` Map(reference → provider base url) for ALL nodes (so the holder can load
// any of them later), and `lazy` Set of refs that should NOT be preloaded. A node's `provider` is an id
// into the page's `providers` table (id → base); absent → host base. `lazy: true` on a node marks it and
// its whole subtree as load-on-demand. Deduped by reference (first occurrence wins).
function collect(
  node: IPageNode,
  providers: Record<string, string>,
  base: string,
  acc: Map<string, string>,
  lazy: Set<string>,
  inheritedLazy: boolean,
): void {
  if (!node || !node.reference) return;
  const nodeLazy = inheritedLazy || node.lazy === true;
  if (!acc.has(node.reference)) {
    const pb = node.provider && providers[node.provider]
      ? withSlash(new URL(providers[node.provider], base).href)
      : base;
    acc.set(node.reference, pb);
    if (nodeLazy) lazy.add(node.reference);
  }
  for (const child of node.children || []) collect(child, providers, base, acc, lazy, nodeLazy);
}

async function run(): Promise<IStartResult> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const System = (globalThis as any).System;
  const { tree, base, catalog: realmCatalog } = installResolverFromPage();

  // every reference the realm has seen → its provider base; lazy refs are not preloaded
  const refBases = new Map<string, string>();

  // Unified catalog: the page-closure slice arrives IN THE ENVELOPE (#pageContent) — there are
  // no manifest fetches anymore. Entities outside the slice (editor insertion, lazy from a
  // foreign provider) are fetched on demand via the co-located `<id>.json` descriptor
  // (immutable, cacheable) with recursion over its edges. Css injection is part of the module
  // LOAD path.
  const catalog = new Map<string, ICatalogEntity | null>(Object.entries(realmCatalog));
  const DEP_PREFIX = '_ns_package_t_package_n_';
  const entityFileUrl = (id: string, file: string, pb: string): string => new URL('modules/' + id + '/' + file, pb).href; // flat layout
  // an artifact of the realm's catalog is addressed by its content, exactly as the shell addressed
  // it; an entity outside it (an editor's insertion) keeps its plain address — one url per
  // entity in a realm, whichever way it is reached
  const sliceIntegrity = (id: string): string | undefined => realmCatalog[id]?.integrity;
  const artifactUrl = (id: string, file: string, pb: string): string => versionedUrl(entityFileUrl(id, file, pb), sliceIntegrity(id));
  const fetched = new Map<string, Promise<ICatalogEntity | null>>();
  const entityOf = (id: string, pb: string): Promise<ICatalogEntity | null> => {
    if (catalog.has(id)) return Promise.resolve(catalog.get(id) ?? null);
    if (!fetched.has(id)) {
      fetched.set(id, fetch(entityFileUrl(id, id + '.json', pb))
        .then((r) => (r.ok ? (r.json() as Promise<ICatalogEntity>) : null))
        .catch(() => null));
    }
    return fetched.get(id)!;
  };
  // transitive closure of an entity over descriptor edges (BFS, id → entity|null)
  const closureOf = async (root: string, pb: string): Promise<Map<string, ICatalogEntity | null>> => {
    const seen = new Map<string, ICatalogEntity | null>();
    const queue = [root];
    while (queue.length) {
      const id = queue.shift()!;
      if (seen.has(id)) continue;
      const e = await entityOf(id, pb);
      seen.set(id, e);
      for (const dep of e?.dependencies ?? []) queue.push(dep);
    }
    return seen;
  };
  // the SHELL declares the css of the whole non-lazy tree — compare by the
  // RESOLVED url (the DOM `href` property is absolute even for relative SSG attributes)
  const injectCssOnce = (href: string): void => {
    for (const existing of document.querySelectorAll('link[rel="stylesheet"]')) {
      if ((existing as HTMLLinkElement).href === href) return;
    }
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    document.head.appendChild(link);
  };
  const cssInjected = new Set<string>();
  const ensureCss = async (ref: string, pb: string): Promise<void> => {
    if (cssInjected.has(ref)) return;
    cssInjected.add(ref);
    const closure = await closureOf(ref, pb);
    // cascade order: dependency-entity css before the module's own (the module overrides)
    const inject = (pkgLayer: boolean): void => {
      for (const [id, e] of closure) {
        if (id.startsWith(DEP_PREFIX) !== pkgLayer) continue;
        for (const a of e?.assets ?? []) {
          if (a.endsWith('.css')) injectCssOnce(artifactUrl(id, a, pb));
        }
      }
    };
    inject(true);
    inject(false);
  };
  // load every referenced module from ITS provider via the SAFE loader. load() never rejects, so
  // Promise.all can't blow up — a failed module lands as { error } inside its IModule and is isolated
  // later by the React error boundary (→ fallback for that subtree only).
  const loader = createModuleLoader(System, (ref: string, pb: string) => artifactUrl(ref, ref + '.js', pb));

  // A page's tree made ready in this realm: the first one at boot, every later one on a
  // client-side move (ADR-0051). Its catalog slice joins the realm's; the css of its eager
  // closure is injected and awaited (the shell declared the first page's — a later page's must
  // be in place before its nodes render); every eager module and the fallback are loaded, a
  // module that failed before is tried again. Lazy nodes load on demand (useModule → Suspense).
  const prepare = async (page: IPageTree): Promise<void> => {
    for (const [id, e] of Object.entries(page.catalog ?? {})) {
      realmCatalog[id] = e;
      catalog.set(id, e);
    }
    const bases = new Map<string, string>();
    const lazy = new Set<string>();
    collect(page, page.providers || {}, base, bases, lazy, false);
    if (page.fallback && !bases.has(page.fallback)) bases.set(page.fallback, base);
    for (const [ref, pb] of bases) if (!refBases.has(ref)) refBases.set(ref, pb);
    const eager = [...bases].filter(([ref]) => !lazy.has(ref));
    await Promise.all(eager.map(([ref, pb]) => ensureCss(ref, pb)));
    for (const [ref] of eager) loader.forget(ref);
    await Promise.all(eager.map(([ref, pb]) => loader.load(ref, pb)));
  };
  await prepare(tree);

  // holder for the React layer — same IModule shape; loadModule enables later dynamic/lazy loads
  // (and pulls the module's stylesheet along — fire-and-forget, css is not render-blocking)
  const providerOf = (ref: string): string => refBases.get(ref) || base;
  const holder: IModulesHolder = {
    getModule: (ref: string): IModule | undefined => loader.get(ref),
    loadModule: (ref: string, pb?: string): Promise<IModule> => {
      const target = pb || providerOf(ref);
      void ensureCss(ref, target);
      return loader.load(ref, target);
    },
    prepare,
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (globalThis as any)[HOLDER] = holder;

  // the root module is CRITICAL — its failure is fatal (nothing to mount); content failures stay
  // isolated. Its SHAPE (the Component export) is the mounting caller's contract, not ours.
  const rootModule = tree.reference ? holder.getModule(tree.reference) : undefined;
  if (!rootModule || rootModule.error || !rootModule.module) {
    throw new Error('[mosetta] root module failed: '
      + (rootModule && rootModule.error ? rootModule.error.message : 'missing from the page tree'));
  }

  // #root sits at the END of body — a script-facet entry may execute before the parser got there
  // in exotic hosts (a spike showed DOMContentLoaded-timing in browsers); the
  // module preloads above already ran in parallel with parsing, only the mount target waits.
  if (document.readyState === 'loading') {
    await new Promise((r) => document.addEventListener('DOMContentLoaded', r, { once: true }));
  }
  const rootEl = document.getElementById('root');
  if (!rootEl) throw new Error('[mosetta] #root not found');
  rootEl.setAttribute('data-modules-holder', HOLDER);

  return { rootEl, tree, holder };
}

// Fatal errors are handled HERE (log + visible message) so callers stay one-liners; a custom
// script facet wanting different handling wraps start() itself.
function reportFatal(e: unknown): void {
  console.error('[mosetta] runtime failed', e);
  const root = document.getElementById('root');
  if (root) root.textContent = '[mosetta] runtime failed: ' + String((e as Error)?.message ?? e);
}

/**
 * Boot the page: resolver prolog, tree module preloads, css, holder. Resolves to
 * `{ rootEl, tree, holder }` for the mounting caller, or `null` after a reported fatal.
 * Idempotent — several script facets on one page share a single boot.
 */
export function start(): Promise<IStartResult | null> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const g = globalThis as any;
  if (!g[STARTED]) {
    g[STARTED] = run().catch((e: unknown) => {
      reportFatal(e);
      return null;
    });
  }
  return g[STARTED];
}
