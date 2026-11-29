import { versionedUrl } from './resolver.js';
import type { IModuleLoader } from './loader.js';

export interface IPageNode {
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
   * Make the realm ready for ANOTHER page's tree (a client-side move): its catalog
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

export interface IPageBootContext {
  tree: IMosaicEnvelope;
  base: string;
  catalog: Record<string, ITileDescriptor>;
  sources: Record<string, string>;
  placed: Record<string, string>;
  moduleLoader: IModuleLoader;
}

export interface ICollectedTreeRefs {
  readonly bases: Map<string, string>;
  readonly lazy: Set<string>;
}

export interface IClosureEntry {
  readonly entity: ITileDescriptor | null;
  readonly at: string;
}

export interface ITileCatalogIndexOptions {
  readonly base: string;
  readonly realmCatalog: Record<string, ITileDescriptor>;
  readonly sources: Record<string, string>;
  readonly placed: Record<string, string>;
  readonly fetchImpl?: typeof fetch;
}

export const withSlash = (url: string): string => (url.endsWith('/') ? url : `${url}/`);

/** Merge a page's `providers` table (key → base) into the realm's table with absolute URLs. */
export function addSources(
  into: Record<string, string>,
  table: Record<string, string> | undefined,
  base: string,
): void {
  for (const [key, at] of Object.entries(table ?? {})) {
    if (typeof at === 'string' && at) into[key] = withSlash(new URL(at, base).href);
  }
}

/**
 * Walk a page tree and collect every referenced tile alongside its base URL and lazy status.
 * First occurrence wins; `lazy: true` marks the node and its whole subtree as load-on-demand.
 */
export function collectTreeRefs(root: IPageNode, base: string): ICollectedTreeRefs {
  const bases = new Map<string, string>();
  const lazy = new Set<string>();

  function walk(node: IPageNode, inheritedLazy: boolean): void {
    if (!node || !node.reference) return;
    const nodeLazy = inheritedLazy || node.lazy === true;
    if (!bases.has(node.reference)) {
      bases.set(node.reference, base);
      if (nodeLazy) lazy.add(node.reference);
    }
    for (const child of node.children || []) walk(child, nodeLazy);
  }

  walk(root, false);
  return { bases, lazy };
}

/**
 * Tracks tile catalog slices, provider bases, and on-demand descriptor discovery for a browser realm.
 */
export class TileCatalogIndex {
  private readonly base: string;

  private readonly realmCatalog: Record<string, ITileDescriptor>;

  private readonly sources: Record<string, string>;

  private readonly placed: Record<string, string>;

  private readonly fetchImpl: typeof fetch;

  private readonly catalog: Map<string, ITileDescriptor | null>;

  private readonly foundAt = new Map<string, string>();

  private readonly fetched = new Map<string, Promise<ITileDescriptor | null>>();

  constructor(options: ITileCatalogIndexOptions) {
    this.base = options.base;
    this.realmCatalog = options.realmCatalog;
    this.sources = options.sources;
    this.placed = options.placed;
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
    this.catalog = new Map<string, ITileDescriptor | null>(Object.entries(options.realmCatalog));
  }

  mergePage(page: IMosaicEnvelope): void {
    addSources(this.sources, page.providers, this.base);
    for (const [id, entry] of Object.entries(page.catalog ?? {})) {
      this.realmCatalog[id] = entry;
      this.catalog.set(id, entry);
    }
  }

  hasKnown(id: string): boolean {
    return this.catalog.has(id) || Boolean(this.realmCatalog[id]);
  }

  hasRealmEntry(id: string): boolean {
    return Boolean(this.realmCatalog[id]);
  }

  sourceBaseOf(id: string, providerBase: string): string {
    const entry = this.catalog.get(id) ?? this.realmCatalog[id];
    if (!entry) return this.foundAt.get(id) ?? providerBase;
    return (entry.provider ? this.sources[entry.provider] : this.base) || providerBase;
  }

  artifactUrl(id: string, file: string, providerBase: string): string {
    const rawUrl = new URL(`modules/${id}/${file}`, this.sourceBaseOf(id, providerBase)).href;
    return versionedUrl(rawUrl, this.realmCatalog[id]?.integrity);
  }

  entityOf(id: string, providerBase: string): Promise<ITileDescriptor | null> {
    if (this.catalog.has(id)) return Promise.resolve(this.catalog.get(id) ?? null);
    const existing = this.fetched.get(id);
    if (existing) return existing;
    const pending = this.discoverEntity(id, providerBase);
    this.fetched.set(id, pending);
    return pending;
  }

  async closureOf(root: string, providerBase: string): Promise<Map<string, IClosureEntry>> {
    const seen = new Map<string, IClosureEntry>();
    const queue: Array<[string, string]> = [[root, providerBase]];
    while (queue.length > 0) {
      const [id, at] = queue.shift()!;
      if (seen.has(id)) continue;
      const entity = await this.entityOf(id, at);
      seen.set(id, { entity, at });
      for (const dep of entity?.dependencies ?? []) queue.push([dep, this.sourceBaseOf(id, at)]);
    }
    return seen;
  }

  async ensureDescriptorBeforeLoad(id: string, parentUrl?: string): Promise<void> {
    if (this.hasKnown(id)) return;
    const importerRoot = parentUrl && parentUrl.includes('/modules/')
      ? parentUrl.slice(0, parentUrl.lastIndexOf('/modules/') + 1)
      : this.base;
    const entity = await this.entityOf(id, importerRoot);
    if (!entity) return;
    this.catalog.set(id, entity);
    if (entity.integrity && !this.realmCatalog[id]) {
      this.realmCatalog[id] = entity;
    }
  }

  private async discoverEntity(id: string, providerBase: string): Promise<ITileDescriptor | null> {
    const candidates = new Set([this.foundAt.get(id) ?? providerBase, ...Object.values(this.sources), this.base]);
    for (const at of candidates) {
      const entity = await this.descriptorAt(id, at);
      if (entity) {
        this.foundAt.set(id, at);
        // the resolver reads the code from where the descriptor lies, too
        this.placed[id] = at;
        return entity;
      }
    }
    return null;
  }

  private async descriptorAt(id: string, at: string): Promise<ITileDescriptor | null> {
    try {
      const response = await this.fetchImpl(new URL(`modules/${id}/${id}.json`, at).href);
      return response.ok ? (await response.json() as ITileDescriptor) : null;
    } catch {
      // fallback: a missing or unreachable descriptor at one provider falls through to the next candidate
      return null;
    }
  }
}
