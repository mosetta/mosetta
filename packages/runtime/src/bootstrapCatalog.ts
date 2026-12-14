import { depCdnPath, entityArtifactPath, formatTileId, isDepId, parseBlueprintRef, tileArtifactFilename, tileArtifactPath } from './naming.js';
import { extractModuleMatch, versionedUrl } from './resolver.js';
import type { IModuleLoader } from './loader.js';

export interface IPageNode { reference?: string; lazy?: boolean; children?: IPageNode[]; }
export interface ITileDescriptor {
  id?: string; assets?: string[]; dependencies?: string[];
  lazyDependencies?: string[]; integrity?: string; provider?: string;
}
export interface IMosaicEnvelope extends IPageNode {
  fallback?: string; providers?: Record<string, string>; settings?: { versions?: unknown };
  hostBase?: string; catalog?: Record<string, ITileDescriptor>;
  extensions?: Readonly<Record<string, readonly { readonly reference: string; readonly palette: string; readonly order: number }[]>>;
  telemetry?: { readonly ingestUrl: string; readonly ingestToken: string; readonly traceId: string; readonly projectId?: string; readonly route?: string; readonly pageId?: string; };
}
export interface ILoadedTile { reference: string; module?: { Component?: unknown } & Record<string, unknown>; error?: Error; }
export interface ITilesHolder {
  getModule(ref: string): ILoadedTile | undefined;
  loadModule(ref: string, providerBase?: string): Promise<ILoadedTile>;
  prepare(tree: IMosaicEnvelope): Promise<void>;
}

export interface IStartResult { rootEl: HTMLElement; tree: IMosaicEnvelope; holder: ITilesHolder; }
export interface IPageBootContext {
  tree: IMosaicEnvelope; base: string; catalog: Record<string, ITileDescriptor>;
  sources: Record<string, string>; placed: Record<string, string>; moduleLoader: IModuleLoader;
}
export interface ICollectedTreeRefs { readonly bases: Map<string, string>; readonly lazy: Set<string>; }
export interface IClosureEntry { readonly entity: ITileDescriptor | null; readonly at: string; }
export interface ITileCatalogIndexOptions {
  readonly base: string; readonly realmCatalog: Record<string, ITileDescriptor>;
  readonly sources: Record<string, string>; readonly placed: Record<string, string>; readonly fetchImpl?: typeof fetch;
}

export const withSlash = (url: string): string => (url.endsWith('/') ? url : `${url}/`);

/** Canonicalize a tile blueprint reference or leave dependency/opaque IDs untouched. */
export function canonicalCatalogId(id: string): string {
  if (isDepId(id)) return id;
  const parsed = parseBlueprintRef(id);
  return parsed ? formatTileId(parsed) : id;
}

/** Look up a catalog descriptor by exact ID, canonical tile ID, or dep alias sharing `depCdnPath`. */
export function lookupCatalogEntry(catalog: Readonly<Record<string, ITileDescriptor>>, id: string): ITileDescriptor | undefined {
  if (catalog[id]) return catalog[id];
  const cdn = depCdnPath(id);
  if (cdn) return Object.entries(catalog).find(([k]) => depCdnPath(k) === cdn)?.[1];
  return catalog[canonicalCatalogId(id)];
}

function hasInvalidEncodedSlash(url: string): boolean {
  for (const seg of url.split(/[?#]/, 1)[0].split('/')) {
    try {
      const dec = decodeURIComponent(seg);
      if (dec.includes('/') || dec.includes('\\')) return true;
    } catch {
      // fallback: malformed percent-encoding cannot resolve to a module root
      return true;
    }
  }
  return false;
}

function importerRootOf(parentUrl: string | undefined, fallbackBase: string): string {
  if (!parentUrl) return fallbackBase;
  if (!hasInvalidEncodedSlash(parentUrl)) {
    const match = extractModuleMatch(parentUrl);
    if (match) return match.root || fallbackBase;
  }
  const rt = parentUrl.lastIndexOf('/runtime/');
  return rt >= 0 ? parentUrl.slice(0, rt + 1) : fallbackBase;
}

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
  const extensions = (root as IMosaicEnvelope).extensions;
  if (extensions && typeof extensions === 'object') {
    for (const entries of Object.values(extensions)) {
      for (const entry of entries ?? []) {
        if (entry?.reference && !bases.has(entry.reference)) {
          bases.set(entry.reference, base);
        }
      }
    }
  }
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

  private readonly pkgBases = new Map<string, string>();

  private readonly fetched = new Map<string, Promise<ITileDescriptor | null>>();

  private readonly byDepCdn = new Map<string, ITileDescriptor>();

  constructor(options: ITileCatalogIndexOptions) {
    this.base = options.base;
    this.realmCatalog = options.realmCatalog;
    this.sources = options.sources;
    this.placed = options.placed;
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
    this.catalog = new Map<string, ITileDescriptor | null>(Object.entries(options.realmCatalog));
    for (const [id, entry] of Object.entries(options.realmCatalog)) {
      const cdn = depCdnPath(id);
      if (cdn) this.byDepCdn.set(cdn, entry);
      if (entry.provider && this.sources[entry.provider]) this.recordPackageBase(id, this.sources[entry.provider]);
    }
  }

  mergePage(page: IMosaicEnvelope): void {
    addSources(this.sources, page.providers, this.base);
    for (const [id, entry] of Object.entries(page.catalog ?? {})) {
      this.realmCatalog[id] = entry;
      this.catalog.set(id, entry);
      const cdn = depCdnPath(id);
      if (cdn) this.byDepCdn.set(cdn, entry);
      if (entry.provider && this.sources[entry.provider]) this.recordPackageBase(id, this.sources[entry.provider]);
    }
  }

  private entryOf(id: string): ITileDescriptor | null | undefined {
    const direct = this.catalog.get(id);
    if (direct !== undefined) return direct;
    if (this.realmCatalog[id]) return this.realmCatalog[id];
    const cdn = depCdnPath(id);
    if (cdn) return this.byDepCdn.get(cdn);
    const canonical = canonicalCatalogId(id);
    return canonical !== id ? (this.catalog.get(canonical) ?? this.realmCatalog[canonical]) : undefined;
  }

  hasKnown(id: string): boolean {
    return this.entryOf(id) !== undefined;
  }

  hasRealmEntry(id: string): boolean {
    const cdn = depCdnPath(id);
    return Boolean(this.realmCatalog[id] ?? (cdn && this.byDepCdn.get(cdn)) ?? this.realmCatalog[canonicalCatalogId(id)]);
  }

  sourceBaseOf(id: string, providerBase: string): string {
    const found = this.foundAt.get(id) ?? this.foundAt.get(canonicalCatalogId(id));
    if (found) return found;
    const entry = this.entryOf(id);
    if (!entry) return providerBase;
    return (entry.provider ? this.sources[entry.provider] : this.base) || providerBase;
  }

  artifactUrl(id: string, file: string, providerBase: string): string {
    const cdn = depCdnPath(id);
    const parsed = cdn ? null : parseBlueprintRef(id);
    let rel: string;
    if (cdn) {
      rel = (file === `${id}.js` || file === `${id}.mjs`) ? cdn : `${cdn.slice(0, cdn.lastIndexOf('/'))}/${file}`;
    } else if (parsed) {
      const fullId = formatTileId(parsed);
      const mainPath = tileArtifactPath(parsed);
      const mainFile = tileArtifactFilename(parsed.tile, parsed.facet);
      const dir = parsed.facet === 'distribution' ? `${parsed.pkg}@${parsed.version}` : `${parsed.pkg}@${parsed.version}/${parsed.tile}`;
      rel = (file === `${id}.js` || file === `${fullId}.js` || file === mainFile || file === mainPath)
        ? (mainPath ?? `${dir}/${file}`)
        : `${dir}/${file}`;
    } else {
      rel = file === `${id}.js` ? file : `${id}/${file}`;
    }
    const rawUrl = new URL(rel, this.sourceBaseOf(id, providerBase)).href;
    return versionedUrl(rawUrl, this.entryOf(id)?.integrity);
  }

  entityOf(id: string, providerBase: string): Promise<ITileDescriptor | null> {
    if (this.catalog.has(id)) return Promise.resolve(this.catalog.get(id) ?? null);
    const known = this.entryOf(id);
    if (known !== undefined) return Promise.resolve(known);
    const key = canonicalCatalogId(id);
    const existing = this.fetched.get(key);
    if (existing) return existing;
    const pending = this.discoverEntity(key, providerBase);
    this.fetched.set(key, pending);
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
    const entity = await this.entityOf(id, importerRootOf(parentUrl, this.base));
    if (!entity) return;
    const key = canonicalCatalogId(id);
    this.catalog.set(key, entity);
    const cdn = depCdnPath(key);
    if (cdn) this.byDepCdn.set(cdn, entity);
    if (entity.integrity && !this.realmCatalog[key]) this.realmCatalog[key] = entity;
  }

  private recordPackageBase(id: string, at: string): void {
    const pkg = parseBlueprintRef(id)?.pkg;
    if (pkg) this.pkgBases.set(pkg, at);
  }

  private sourceHintFor(id: string): string | undefined {
    const pkg = parseBlueprintRef(id)?.pkg;
    if (!pkg) return undefined;
    const known = this.pkgBases.get(pkg) ?? this.sources[pkg];
    if (known) return known;
    const slash = pkg.lastIndexOf('/');
    return slash >= 0 ? this.sources[pkg.slice(slash + 1)] : undefined;
  }

  private async discoverEntity(id: string, providerBase: string): Promise<ITileDescriptor | null> {
    if (id.endsWith('.css')) {
      const slash = id.lastIndexOf('/');
      const asset = slash >= 0 ? id.slice(slash + 1) : id;
      return isDepId(id) ? { id, assets: [asset], dependencies: [] } : null;
    }
    const hint = providerBase === this.base ? this.sourceHintFor(id) : undefined;
    const candidates = new Set([this.foundAt.get(id), hint, providerBase, ...Object.values(this.sources), this.base].filter((v): v is string => Boolean(v)));
    for (const at of candidates) {
      const entity = await this.descriptorAt(id, at);
      if (entity) {
        this.foundAt.set(id, at);
        this.recordPackageBase(id, at);
        this.placed[id] = at;
        return entity;
      }
    }
    return null;
  }

  private async descriptorAt(id: string, at: string): Promise<ITileDescriptor | null> {
    if (id.endsWith('.css')) return null;
    try {
      const rel = entityArtifactPath(id, 'json') ?? `${id}.json`;
      const response = await this.fetchImpl(new URL(rel, at).href);
      return response.ok ? (await response.json() as ITileDescriptor) : null;
    } catch {
      // fallback: a missing or unreachable descriptor at one provider falls through to the next candidate
      return null;
    }
  }
}
