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
import { versionedUrl } from './resolver.js';
import {
  bootMosettaScripts,
  createBrowserScriptLoader,
  createModuleLoader,
  LOADER_GLOBAL,
} from './loader.js';
import type { IModuleLoader } from './loader.js';
import { createTileLoader } from './tileLoader.js';

const HOLDER = '__mosettaModules__';
const PAGE_BOOT = '__mosettaPageBoot__';
const STARTED = '__mosettaStarted__';

interface IPageNode {
  reference?: string;
  lazy?: boolean;
  children?: IPageNode[];
}

export interface ITileDescriptor {
  id?: string;
  assets?: string[];
  dependencies?: string[];
  /** lazy dependencies from dynamic `import()` — loaded on demand via `__meta.import()` */
  lazyDependencies?: string[];
  /** SRI of the entity's main artifact — also its content address (versionedUrl) */
  integrity?: string;
  /** the key of the code source it lives with (the page's `providers` names its base); absent — the host */
  provider?: string;
}

export interface IMosaicEnvelope extends IPageNode {
  fallback?: string;
  /** the page's code sources other than the host: key → public base (stamped by the shell) */
  providers?: Record<string, string>;
  settings?: { versions?: unknown };
  // stamped by the SSR shell at render time; absent in SSG (relative hosting)
  hostBase?: string;
  // slice of the unified catalog: entities of the page's transitive closure — from it the
  // runtime handles loading/css with the same structure the server shell uses
  catalog?: Record<string, ITileDescriptor>;
  // optional browser telemetry config (traceId, ingestUrl, signed ingestToken) stamped by the host
  telemetry?: {
    readonly ingestUrl: string;
    readonly ingestToken: string;
    readonly traceId: string;
    readonly projectId?: string;
    readonly route?: string;
    readonly pageId?: string;
  };
}

export interface ILoadedTile {
  reference: string;
  module?: { Component?: unknown } & Record<string, unknown>;
  error?: Error;
}

export interface ITilesHolder {
  getModule(ref: string): ILoadedTile | undefined;
  loadModule(ref: string, providerBase?: string): Promise<ILoadedTile>;
  /**
   * Make the realm ready for ANOTHER page's tree (a client-side move, ADR-0051): its catalog
   * slice joins the realm's (content addresses and SRI for its artifacts, like the first page's),
   * the css of its eager closure is injected and AWAITED, every eager module and the fallback are
   * loaded. After it, swapping the tree in renders without a missing module.
   */
  prepare(tree: IMosaicEnvelope): Promise<void>;
}

export interface IStartResult {
  rootEl: HTMLElement;
  tree: IMosaicEnvelope;
  holder: ITilesHolder;
}

const withSlash = (u: string): string => (u.endsWith('/') ? u : u + '/');

/** a page's `providers` table (key → base) into the realm's, every base absolute */
function addSources(into: Record<string, string>, table: Record<string, string> | undefined, base: string): void {
  for (const [key, at] of Object.entries(table ?? {})) {
    if (typeof at === 'string' && at) into[key] = withSlash(new URL(at, base).href);
  }
}

export interface IPageBootContext {
  tree: IMosaicEnvelope;
  base: string;
  catalog: Record<string, ITileDescriptor>;
  sources: Record<string, string>;
  placed: Record<string, string>;
  moduleLoader: IModuleLoader;
}

/**
 * The loader PROLOG: read the `#pageContent` envelope, derive the host base and create the
 * page's factory module loader (`globalThis.__mosettaLoader__`). Idempotent — `loader.js` executes
 * it before any entry runs, and `start()` reuses the cached result: several script facets on one
 * page bootstrap once. `#pageContent` sits ABOVE `loader.js`, so it is always parsed first.
 */
export function installLoaderFromPage(): IPageBootContext {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const g = globalThis as any;
  if (g[PAGE_BOOT]) return g[PAGE_BOOT];
  const el = document.getElementById('pageContent');
  if (!el) throw new Error('[mosetta] #pageContent not found');
  const tree = JSON.parse(el.textContent ?? '') as IMosaicEnvelope;

  // host distributive root: stamped by the shell (`hostBase`), or the page's own directory —
  // SSG serves the page at the provider root, so '.' resolves to it (|| — an empty stamp means
  // "relative hosting" too)
  const base = withSlash(new URL(tree.hostBase || '.', location.href).href);

  // version alignment (singleton/pin) is DATA from the app node's settings — not baked in here.
  // Artifact urls are content-addressed by the page's catalog slice (see versionedUrl): the same
  // hashes the shell put on its preload links, so a preload and its use are one address. The
  // slice is the REALM's catalog from here on: a later page's slice joins it (prepare), and the
  // resolver reads it live
  const catalog: Record<string, ITileDescriptor> = { ...(tree.catalog ?? {}) };
  // the page's code sources other than the host (ADR-0070): an entity of the catalog that names one
  // is read from its base — blocks, packages and singletons alike; later pages add theirs (prepare)
  const sources: Record<string, string> = {};
  addSources(sources, tree.providers, base);
  // where an entity OUTSIDE the catalog was found — by its descriptor, beside its importer or at
  // another tile host the realm knows (the holder fills it as it reads a closure): a block of a
  // tile palette placed or previewed in the workbench imports packages its own source does not
  // keep, at versions the workbench's slice does not name — they lie with the host
  const placed: Record<string, string> = {};
  // the catalog's word on where an entity lives: the base of the source its entry names, the
  // host's when the entry names none (a host package imported by another source's block lies with
  // the host — a tile palette is built over the host's tiles); an id the catalog does not know —
  // where its descriptor was found; else undefined: the resolver co-locates it with its importer
  const baseOf = (id: string): string | undefined => {
    const entry = catalog[id];
    if (!entry) return placed[id];
    return entry.provider ? sources[entry.provider] : base;
  };
  const moduleLoader = createModuleLoader({
    base,
    config: tree.settings && tree.settings.versions,
    integrityOf: (id: string) => catalog[id]?.integrity,
    baseOf,
    loadScript: createBrowserScriptLoader(),
  });
  g[LOADER_GLOBAL] = moduleLoader;
  g[PAGE_BOOT] = { tree, base, catalog, sources, placed, moduleLoader };
  return g[PAGE_BOOT];
}

/** Entry point invoked by `loader.js`: installs the loader from `#pageContent` and boots `<script type="mosetta-module">` entries. */
export function bootPageLoader(): IPageBootContext {
  const ctx = installLoaderFromPage();
  bootMosettaScripts(ctx.moduleLoader);
  return ctx;
}

// Walk the tree → fill `acc` Map(reference → base url to ask from) for ALL nodes (so the holder can
// load any of them later), and `lazy` Set of refs that should NOT be preloaded. The page never says
// where its code lives: the base asked from is the host's, and the catalog names another source's
// (sourceBaseOf). `lazy: true` on a node marks it and its whole subtree as load-on-demand. Deduped by
// reference (first occurrence wins).
function collect(node: IPageNode, base: string, acc: Map<string, string>, lazy: Set<string>, inheritedLazy: boolean): void {
  if (!node || !node.reference) return;
  const nodeLazy = inheritedLazy || node.lazy === true;
  if (!acc.has(node.reference)) {
    acc.set(node.reference, base);
    if (nodeLazy) lazy.add(node.reference);
  }
  for (const child of node.children || []) collect(child, base, acc, lazy, nodeLazy);
}

async function run(): Promise<IStartResult> {
  const { tree, base, catalog: realmCatalog, sources, placed, moduleLoader } = installLoaderFromPage();

  // every reference the realm has seen → its provider base; lazy refs are not preloaded
  const refBases = new Map<string, string>();

  // Unified catalog: the page-closure slice arrives IN THE ENVELOPE (#pageContent) — there are
  // no manifest fetches anymore. Entities outside the slice (editor insertion, lazy from a
  // foreign provider) are fetched on demand via the co-located `<id>.json` descriptor
  // (immutable, cacheable) with recursion over its edges. Css injection is part of the module
  // LOAD path.
  const catalog = new Map<string, ITileDescriptor | null>(Object.entries(realmCatalog));
  const DEP_PREFIX = '_ns_package_t_package_n_';
  // where an entity outside the catalog was found: beside its importer, or at another tile host the
  // realm knows — a block of a project's palette placed in the editor is loaded by the workbench's
  // page, whose slice does not name it
  const foundAt = new Map<string, string>();
  // an entity lives with the code source its catalog entry names, the host when it names none; an
  // entity outside the catalog — where its descriptor was found, else the base it was asked from
  const sourceBaseOf = (id: string, pb: string): string => {
    const entry = catalog.get(id) ?? realmCatalog[id];
    if (!entry) return foundAt.get(id) ?? pb;
    return (entry.provider ? sources[entry.provider] : base) || pb;
  };
  const entityFileUrl = (id: string, file: string, pb: string): string => new URL('modules/' + id + '/' + file, sourceBaseOf(id, pb)).href; // flat layout
  // an artifact of the realm's catalog is addressed by its content, exactly as the shell addressed
  // it; an entity outside it (an editor's insertion) keeps its plain address — one url per
  // entity in a realm, whichever way it is reached
  const sliceIntegrity = (id: string): string | undefined => realmCatalog[id]?.integrity;
  const artifactUrl = (id: string, file: string, pb: string): string => versionedUrl(entityFileUrl(id, file, pb), sliceIntegrity(id));
  const fetched = new Map<string, Promise<ITileDescriptor | null>>();
  const descriptorAt = (id: string, at: string): Promise<ITileDescriptor | null> => fetch(new URL('modules/' + id + '/' + id + '.json', at).href)
    .then((r) => (r.ok ? (r.json() as Promise<ITileDescriptor>) : null))
    .catch(() => null);
  // an entity outside the catalog: its co-located descriptor beside the base it was asked from, else
  // at the realm's other tile hosts (the host last) — the first that has it is where it lives
  const entityOf = (id: string, pb: string): Promise<ITileDescriptor | null> => {
    if (catalog.has(id)) return Promise.resolve(catalog.get(id) ?? null);
    if (!fetched.has(id)) {
      fetched.set(id, (async () => {
        for (const at of new Set([foundAt.get(id) ?? pb, ...Object.values(sources), base])) {
          const entity = await descriptorAt(id, at);
          if (entity) {
            foundAt.set(id, at);
            // the resolver reads the code from where the descriptor lies, too
            placed[id] = at;
            return entity;
          }
        }
        return null;
      })());
    }
    return fetched.get(id)!;
  };
  // transitive closure of an entity over descriptor edges (BFS, id → entity|null and the base it
  // was asked from); a dependency the catalog does not place is asked from where its importer lies
  const closureOf = async (root: string, pb: string): Promise<Map<string, { entity: ITileDescriptor | null; at: string }>> => {
    const seen = new Map<string, { entity: ITileDescriptor | null; at: string }>();
    const queue: Array<[string, string]> = [[root, pb]];
    while (queue.length) {
      const [id, at] = queue.shift()!;
      if (seen.has(id)) continue;
      const entity = await entityOf(id, at);
      seen.set(id, { entity, at });
      for (const dep of entity?.dependencies ?? []) queue.push([dep, sourceBaseOf(id, at)]);
    }
    return seen;
  };
  // A stylesheet IN PLACE: applied, or given up on. A module must not render before its css is —
  // the shell declares the first page's (render-blocking in the head), but a module loaded later
  // (the editor's tree and canvas, a hosted form, a lazy block) rendered raw for as long as its css
  // took to arrive: unstyled buttons, icons blown up to the width of the screen. A sheet that
  // fails, or never answers, does not hold the page hostage — it is given up on after a while.
  const STYLESHEET_PATIENCE_MS = 5000;
  const sheetReady = (link: HTMLLinkElement): Promise<void> => {
    if (link.sheet) return Promise.resolve(); // applied already (a cross-origin sheet still has one)
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (): void => {
        clearTimeout(timer);
        link.removeEventListener('load', done);
        link.removeEventListener('error', done);
        resolve();
      };
      timer = setTimeout(done, STYLESHEET_PATIENCE_MS);
      link.addEventListener('load', done);
      link.addEventListener('error', done);
    });
  };
  // the SHELL declares the css of the whole non-lazy tree — compare by the
  // RESOLVED url (the DOM `href` property is absolute even for relative SSG attributes). A sheet the
  // shell declared is not waited for: it was render-blocking in the head, so it is applied — or it
  // failed, and a failed one never says so again (waiting would hold every boot for the patience).
  // A sheet THIS loader put in is waited for by everyone who needs it.
  const injected = new Map<string, Promise<void>>();
  const injectCssOnce = (href: string): Promise<void> => {
    const ours = injected.get(href);
    if (ours) return ours;
    for (const existing of document.querySelectorAll('link[rel="stylesheet"]')) {
      if ((existing as HTMLLinkElement).href === href) return Promise.resolve();
    }
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    const ready = sheetReady(link);
    injected.set(href, ready);
    document.head.appendChild(link);
    return ready;
  };
  // one promise per module: whoever asks again waits for the same sheets
  const cssReady = new Map<string, Promise<void>>();
  const ensureCss = (ref: string, pb: string): Promise<void> => {
    const known = cssReady.get(ref);
    if (known) return known;
    const ready = (async () => {
      const closure = await closureOf(ref, pb);
      // cascade order: dependency-entity css before the module's own (the module overrides) —
      // the links go into the head in that order, and are waited for together
      const sheets: Promise<void>[] = [];
      const inject = (pkgLayer: boolean): void => {
        for (const [id, { entity, at }] of closure) {
          if (id.startsWith(DEP_PREFIX) !== pkgLayer) continue;
          for (const a of entity?.assets ?? []) {
            if (a.endsWith('.css')) sheets.push(injectCssOnce(artifactUrl(id, a, at)));
          }
        }
      };
      inject(true);
      inject(false);
      await Promise.all(sheets);
    })().catch(() => undefined); // a closure that cannot be read styles nothing — the module still loads
    cssReady.set(ref, ready);
    return ready;
  };
  // Ensure dynamic `import('external')` for an entity outside the initial catalog slice can still
  // discover its descriptor (source base + integrity) before the script tag is injected.
  moduleLoader.setBeforeLoad(async (id: string, parentUrl?: string) => {
    if (catalog.has(id) || realmCatalog[id]) return;
    const importerRoot = parentUrl && parentUrl.includes('/modules/')
      ? parentUrl.slice(0, parentUrl.lastIndexOf('/modules/') + 1)
      : base;
    const entity = await entityOf(id, importerRoot);
    if (entity) {
      catalog.set(id, entity);
      if (entity.integrity && !realmCatalog[id]) {
        realmCatalog[id] = entity;
      }
    }
  });
  // load every referenced module from ITS provider via the SAFE loader. load() never rejects, so
  // Promise.all can't blow up — a failed module lands as { error } inside its ILoadedTile and is isolated
  // later by the React error boundary (→ fallback for that subtree only).
  const loader = createTileLoader(moduleLoader, (ref: string, pb: string) => artifactUrl(ref, ref + '.js', pb));
  // What the React layer may see: a module HANDED OVER — loaded, with its stylesheets in place. The
  // loader holds a module the moment its code is in, and a render in between (a Suspense boundary
  // retried because a neighbour's sheets arrived first) found it there and drew it raw: the
  // editor's canvas, with its icons the width of the screen, while its sheet was still on the way.
  const handedOver = new Set<string>();

  // A page's tree made ready in this realm: the first one at boot, every later one on a
  // client-side move (ADR-0051). Its catalog slice joins the realm's; the css of its eager
  // closure is injected and awaited (the shell declared the first page's — a later page's must
  // be in place before its nodes render); every eager module and the fallback are loaded, a
  // module that failed before is tried again. Lazy nodes load on demand (useTile → Suspense).
  const prepare = async (page: IMosaicEnvelope): Promise<void> => {
    addSources(sources, page.providers, base);
    for (const [id, e] of Object.entries(page.catalog ?? {})) {
      realmCatalog[id] = e;
      catalog.set(id, e);
    }
    const bases = new Map<string, string>();
    const lazy = new Set<string>();
    collect(page, base, bases, lazy, false);
    if (page.fallback && !bases.has(page.fallback)) bases.set(page.fallback, base);
    for (const [ref, pb] of bases) if (!refBases.has(ref)) refBases.set(ref, pb);
    const eager = [...bases].filter(([ref]) => !lazy.has(ref));
    await Promise.all(eager.map(([ref, pb]) => ensureCss(ref, pb)));
    for (const [ref] of eager) loader.forget(ref);
    await Promise.all(eager.map(([ref, pb]) => loader.load(ref, pb)));
    for (const [ref] of eager) handedOver.add(ref); // their css was awaited above
  };
  await prepare(tree);

  // holder for the React layer — same ILoadedTile shape; loadModule enables later dynamic/lazy loads.
  // A module loaded so is READY only with its stylesheets in place: the code and the css are
  // fetched side by side, and the module is handed over once both are — getModule does not show
  // it before (its Suspense boundary, or whoever awaits it, waits that long — never renders it
  // raw). One promise per module while it is on its way: Suspense gets the same one every render.
  const providerOf = (ref: string): string => refBases.get(ref) || base;
  const handing = new Map<string, Promise<ILoadedTile>>();
  const holder: ITilesHolder = {
    getModule: (ref: string): ILoadedTile | undefined => (handedOver.has(ref) ? loader.get(ref) : undefined),
    loadModule: (ref: string, pb?: string): Promise<ILoadedTile> => {
      const ready = handedOver.has(ref) ? loader.get(ref) : undefined;
      if (ready && !ready.error) return Promise.resolve(ready);
      const pending = handing.get(ref);
      if (pending) return pending;
      const handover = (async () => {
        const startedAt = Date.now();
        const asked = pb || providerOf(ref);
        // an entity outside the catalog: found first — its code loads from where its descriptor lies
        if (!catalog.has(ref) && !realmCatalog[ref]) await entityOf(ref, asked);
        const target = sourceBaseOf(ref, asked);
        // a failure before (asked where it does not lie) is tried again
        loader.forget(ref);
        // an entity outside the catalog: its closure read FIRST — every dependency placed where its
        // descriptor lies before the code that imports it is resolved (the css comes with it)
        if (!realmCatalog[ref]) await ensureCss(ref, target);
        const [, loaded] = await Promise.all([ensureCss(ref, target), loader.load(ref, target)]);
        handedOver.add(ref);
        handing.delete(ref);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const tel = (globalThis as any).__mosettaTelemetry__?.handle as {
          event?(name: string, attrs?: Record<string, unknown>, extra?: { durationMs?: number }): void;
          error?(err: unknown, attrs?: Record<string, unknown>, name?: string): void;
        } | undefined;
        if (tel) {
          if (loaded.error) tel.error?.(loaded.error, { ref }, 'lazy.failed');
          else tel.event?.('lazy.loaded', { ref }, { durationMs: Date.now() - startedAt });
        }
        return loaded;
      })();
      handing.set(ref, handover);
      return handover;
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
