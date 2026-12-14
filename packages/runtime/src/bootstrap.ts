// Layer 2 browser bootstrap CSS/handover invariant:
// - `getModule(ref)` MUST NOT resolve a tile before its CSS stylesheets are applied (gated via
//   `handedOver` after `styles.ensureCss()` + `loader.load()` settle), preventing FOUC on the
//   editor canvas and during lazy client navigation. Static `<head>` sheets are not awaited.
//
// mosetta bootstrap — the browser start of a page. Deliberately
// package-agnostic — it knows nothing about react/di/etc. It only: (1) installs the factory
// module loader from the app node's version settings — an IDEMPOTENT prolog, because
// the loader artifact runs it too, (2) loads every module referenced by the embedded page tree
// — each from ITS OWN provider (multi-provider), and (3) RETURNS `{ rootEl, tree, holder }` —
// mounting is the caller's business (`@mosetta/react/start` for the react default; a custom
// script facet brings its own).
//
// The HOST DISTRIBUTIVE ROOT is data: the shell stamps `hostBase` into the pageContent envelope
// at render time (the STORED doc stays environment-agnostic). Absent → resolved relative to the
// page's own URL ('.'), which covers SSG/static hosting where the page sits at the provider root.
import { Errors } from '@mosetta/core';
import { isDepId, parseBlueprintRef, parseDepId, tileArtifactFilename } from './naming.js';
import {
  bootMosettaScripts,
  createBrowserScriptLoader,
  createModuleLoader,
  LOADER_GLOBAL,
} from './loader.js';
import type { IModuleLoader } from './loader.js';
import { createTileLoader } from './tileLoader.js';
import type { ITileLoader } from './tileLoader.js';
import { RuntimeError } from './errors';
import {
  addSources,
  canonicalCatalogId,
  collectTreeRefs,
  lookupCatalogEntry,
  TileCatalogIndex,
  withSlash,
} from './bootstrapCatalog';
import type {
  ILoadedTile,
  IMosaicEnvelope,
  IPageBootContext,
  IStartResult,
  ITileDescriptor,
  ITilesHolder,
} from './bootstrapCatalog';
import { StylesheetInjector } from './bootstrapStyles';

export { RuntimeError } from './errors';
export type { IRuntimeErrorOptions, TRuntimeErrorType } from './errors';
export { addSources, collectTreeRefs, TileCatalogIndex, withSlash } from './bootstrapCatalog';
export { StylesheetInjector } from './bootstrapStyles';
export type {
  IClosureEntry,
  ICollectedTreeRefs,
  ILoadedTile,
  IMosaicEnvelope,
  IPageBootContext,
  IPageNode,
  IStartResult,
  ITileCatalogIndexOptions,
  ITileDescriptor,
  ITilesHolder,
} from './bootstrapCatalog';

const HOLDER = '__mosettaModules__';
const PAGE_BOOT = '__mosettaPageBoot__';
const STARTED = '__mosettaStarted__';

interface ITelemetryHandleLike {
  event?(name: string, attrs?: Record<string, unknown>, extra?: { durationMs?: number }): void;
  error?(err: unknown, attrs?: Record<string, unknown>, name?: string): void;
}

interface IBootGlobalThis {
  [HOLDER]?: ITilesHolder;
  [PAGE_BOOT]?: IPageBootContext;
  [STARTED]?: Promise<IStartResult | null>;
  [LOADER_GLOBAL]?: IModuleLoader;
  __mosettaTelemetry__?: { readonly handle?: ITelemetryHandleLike };
}

function bootGlobal(): IBootGlobalThis {
  return globalThis as unknown as IBootGlobalThis;
}

/**
 * The loader PROLOG: read the `#pageContent` envelope, derive the host base and create the
 * page's factory module loader (`globalThis.__mosettaLoader__`). Idempotent — `loader.js` executes
 * it before any entry runs, and `start()` reuses the cached result: several script facets on one
 * page bootstrap once. `#pageContent` sits ABOVE `loader.js`, so it is always parsed first.
 */
export function installLoaderFromPage(): IPageBootContext {
  const g = bootGlobal();
  if (g[PAGE_BOOT]) return g[PAGE_BOOT];
  const el = document.getElementById('pageContent');
  if (!el) throw RuntimeError.pageContentMissing();
  const tree = JSON.parse(el.textContent ?? '') as IMosaicEnvelope;

  // host distributive root: stamped by the shell (`hostBase`), or the page's own directory —
  // SSG serves the page at the provider root, so '.' resolves to it
  const base = withSlash(new URL(tree.hostBase || '.', location.href).href);
  const catalog: Record<string, ITileDescriptor> = { ...(tree.catalog ?? {}) };
  const sources: Record<string, string> = {};
  addSources(sources, tree.providers, base);
  const placed: Record<string, string> = {};

  const baseOf = (id: string): string | undefined => {
    const entry = lookupCatalogEntry(catalog, id);
    if (entry?.provider) return sources[entry.provider];
    const discovered = placed[id] ?? placed[canonicalCatalogId(id)];
    if (discovered) return discovered;
    return entry ? base : undefined;
  };

  const moduleLoader = createModuleLoader({
    base,
    config: tree.settings?.versions as Parameters<typeof createModuleLoader>[0] extends { config?: infer C } ? C : undefined,
    integrityOf: (id: string) => lookupCatalogEntry(catalog, id)?.integrity,
    baseOf,
    loadScript: createBrowserScriptLoader(),
  });

  const ctx: IPageBootContext = { tree, base, catalog, sources, placed, moduleLoader };
  g[LOADER_GLOBAL] = moduleLoader;
  g[PAGE_BOOT] = ctx;
  return ctx;
}

/** Entry point invoked by `loader.js`: installs the loader from `#pageContent` and boots `<script type="mosetta-module">` entries. */
export function bootPageLoader(): IPageBootContext {
  const ctx = installLoaderFromPage();
  bootMosettaScripts(ctx.moduleLoader);
  return ctx;
}

interface IBootstrapTilesHolderOptions {
  readonly base: string;
  readonly catalog: TileCatalogIndex;
  readonly styles: StylesheetInjector;
  readonly moduleLoader: IModuleLoader;
}

/**
 * Browser-side tiles holder: coordinates catalog slicing, stylesheet handover, and safe module loading.
 */
class BootstrapTilesHolder implements ITilesHolder {
  private readonly base: string;

  private readonly catalog: TileCatalogIndex;

  private readonly styles: StylesheetInjector;

  private readonly refBases = new Map<string, string>();

  private readonly handedOver = new Set<string>();

  private readonly handing = new Map<string, Promise<ILoadedTile>>();

  private readonly loader: ITileLoader;

  constructor(options: IBootstrapTilesHolderOptions) {
    this.base = options.base;
    this.catalog = options.catalog;
    this.styles = options.styles;
    this.loader = createTileLoader(
      options.moduleLoader,
      (ref: string, pb: string) => {
        const parsed = parseBlueprintRef(ref);
        return this.catalog.artifactUrl(ref, parsed ? tileArtifactFilename(parsed.tile, parsed.facet) : `${ref}.js`, pb);
      },
    );
  }

  getModule(ref: string): ILoadedTile | undefined {
    return this.handedOver.has(ref) ? this.loader.get(ref) : undefined;
  }

  loadModule(ref: string, providerBase?: string): Promise<ILoadedTile> {
    const ready = this.getModule(ref);
    if (ready && !ready.error) return Promise.resolve(ready);
    const pending = this.handing.get(ref);
    if (pending) return pending;

    const handover = this.executeHandover(ref, providerBase);
    this.handing.set(ref, handover);
    return handover;
  }

  async prepare(page: IMosaicEnvelope): Promise<void> {
    this.catalog.mergePage(page);
    const { bases, lazy } = collectTreeRefs(page, this.base);
    if (page.fallback && !bases.has(page.fallback)) bases.set(page.fallback, this.base);
    for (const [ref, pb] of bases) {
      if (!this.refBases.has(ref)) this.refBases.set(ref, pb);
    }
    const eager = [...bases].filter(([ref]) => !lazy.has(ref));
    await Promise.all(eager.map(([ref, pb]) => this.styles.ensureCss(ref, pb)));
    for (const [ref] of eager) this.loader.forget(ref);
    await Promise.all(eager.map(([ref, pb]) => this.loader.load(ref, pb)));
    for (const [ref] of eager) this.handedOver.add(ref);
  }

  private async executeHandover(ref: string, providerBase?: string): Promise<ILoadedTile> {
    const startedAt = Date.now();
    const asked = providerBase || this.refBases.get(ref) || this.base;
    if (!this.catalog.hasKnown(ref)) await this.catalog.entityOf(ref, asked);
    const target = this.catalog.sourceBaseOf(ref, asked);
    this.loader.forget(ref);
    // An entity outside the catalog resolves its closure first so dependencies are placed before code executes.
    if (!this.catalog.hasRealmEntry(ref)) await this.styles.ensureCss(ref, target);
    const [, loaded] = await Promise.all([
      this.styles.ensureCss(ref, target),
      this.loader.load(ref, target) as Promise<ILoadedTile>,
    ]);
    this.handedOver.add(ref);
    this.handing.delete(ref);
    this.reportLazyTelemetry(ref, loaded, startedAt);
    return loaded;
  }

  private reportLazyTelemetry(ref: string, loaded: ILoadedTile, startedAt: number): void {
    const tel = bootGlobal().__mosettaTelemetry__?.handle;
    if (!tel) return;
    if (loaded.error) tel.error?.(loaded.error, { ref }, 'lazy.failed');
    else tel.event?.('lazy.loaded', { ref }, { durationMs: Date.now() - startedAt });
  }
}

async function waitForRootElement(): Promise<HTMLElement> {
  if (document.readyState === 'loading') {
    await new Promise<void>((resolve) => {
      document.addEventListener('DOMContentLoaded', () => resolve(), { once: true });
    });
  }
  const rootEl = document.getElementById('root');
  if (!rootEl) throw RuntimeError.rootElementMissing();
  return rootEl;
}

/** Aligns a `deps/` ID to its singleton `settings.versions.shared` target before descriptor discovery. */
export function alignSharedDepId(id: string, versions: unknown): string {
  const shared = (versions as { readonly shared?: Readonly<Record<string, { readonly version?: string }>> } | undefined)?.shared;
  if (!shared || !isDepId(id)) return id;
  const parsed = parseDepId(id);
  if (!parsed) return id;
  const spec = parsed.subpath ? `${parsed.pkg}/${parsed.subpath}` : parsed.pkg;
  const version = (shared[spec] ?? shared[parsed.pkg])?.version;
  if (!version || version === parsed.version) return id;
  return parsed.subpath ? `deps/${parsed.pkg}@${version}/${parsed.subpath}` : `deps/${parsed.pkg}@${version}`;
}

async function run(): Promise<IStartResult> {
  const { tree, base, catalog: realmCatalog, sources, placed, moduleLoader } = installLoaderFromPage();
  const catalog = new TileCatalogIndex({ base, realmCatalog, sources, placed });
  const styles = new StylesheetInjector(catalog);

  moduleLoader.setBeforeLoad((id: string, parentUrl?: string) => catalog.ensureDescriptorBeforeLoad(
    alignSharedDepId(id, tree.settings?.versions),
    parentUrl,
  ));

  const holder = new BootstrapTilesHolder({ base, catalog, styles, moduleLoader });
  await holder.prepare(tree);
  bootGlobal()[HOLDER] = holder;

  const rootModule = tree.reference ? holder.getModule(tree.reference) : undefined;
  if (!rootModule || rootModule.error || !rootModule.module) {
    throw RuntimeError.rootModuleFailed(rootModule?.error);
  }

  const rootEl = await waitForRootElement();
  rootEl.setAttribute('data-modules-holder', HOLDER);
  return { rootEl, tree, holder };
}

function reportFatal(caught: unknown): void {
  console.error('[mosetta] runtime failed', caught);
  const root = document.getElementById('root');
  if (root) root.textContent = `[mosetta] runtime failed: ${Errors.toError(caught).message}`;
}

/**
 * Boot the page: resolver prolog, tree module preloads, css, holder. Resolves to
 * `{ rootEl, tree, holder }` for the mounting caller, or `null` after a reported fatal.
 * Idempotent — several script facets on one page share a single boot.
 */
export function start(): Promise<IStartResult | null> {
  const g = bootGlobal();
  if (!g[STARTED]) {
    g[STARTED] = run().catch((caught: unknown) => {
      reportFatal(caught);
      return null;
    });
  }
  return g[STARTED];
}
