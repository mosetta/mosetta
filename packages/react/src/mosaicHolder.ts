import * as reactModule from 'react';
import * as reactJsxRuntime from 'react/jsx-runtime';
import * as reactJsxDevRuntime from 'react/jsx-dev-runtime';
import * as mosettaCore from '@mosetta/core';
import { mergeTileHosts } from '@mosetta/core';
import type { ITileDescriptorLike, ITileHostDescriptors } from '@mosetta/core';
import * as mosettaDi from '@mosetta/di';
import * as mosettaRuntime from '@mosetta/runtime';
import * as mosettaRuntimeClient from '@mosetta/runtime/client';
import { collectTreeRefs, StylesheetInjector, TileCatalogIndex, withSlash } from '@mosetta/runtime/bootstrap';
import type {
  ILoadedTile, IMosaicEnvelope, IPageNode, ITileDescriptor, ITilesHolder as IBootstrapTilesHolder,
} from '@mosetta/runtime/bootstrap';
import { createBrowserScriptLoader, createModuleLoader } from '@mosetta/runtime/loader';
import type { IModuleLoader } from '@mosetta/runtime/loader';
import { parseBlueprintRef, parseDepId, tileArtifactFilename } from '@mosetta/core/naming';
import { createTileLoader } from '@mosetta/runtime/tile-loader';
import type { ITileLoader } from '@mosetta/runtime/tile-loader';
import * as mosettaReact from './react';

export interface ITileHostConfig {
  readonly url: string;
  readonly key?: string;
}

export type TTileHostInput = string | ITileHostConfig;

export interface IMosaicVersionsConfig {
  readonly shared?: Readonly<Record<string, unknown>>;
}

export interface IMosaicHolderOptions {
  readonly tileHosts: readonly TTileHostInput[];
  readonly versions?: IMosaicVersionsConfig;
  readonly substitutions?: Readonly<Record<string, unknown>>;
  readonly fetch?: typeof fetch;
}

export interface IMosaicTilesHolder extends IBootstrapTilesHolder {
  readonly warnings: readonly string[];
  readonly moduleLoader: IModuleLoader;
  ensureCatalog(): Promise<void>;
  isPrepared(tree: IPageNode): boolean;
}

interface INormalizedTileHost {
  readonly key: string;
  readonly url: string;
}

interface IHolderRuntime {
  readonly hosts: readonly INormalizedTileHost[];
  readonly base: string;
  readonly fetchImpl: typeof fetch | undefined;
  readonly catalog: TileCatalogIndex;
  readonly styles: StylesheetInjector | null;
  readonly loader: ITileLoader;
  readonly refBases: Map<string, string>;
  readonly handedOver: Set<string>;
  readonly handing: Map<string, Promise<ILoadedTile>>;
  catalogPromise: Promise<void> | null;
  warnings: readonly string[];
}

type TCatalogEntry = ITileDescriptor & ITileDescriptorLike;

const SUB_PREFIX = 'mosetta-sub:';

function normalizeHostUrl(raw: string): string {
  const trimmed = raw.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return withSlash(trimmed);
  if (typeof location !== 'undefined' && location.href) return withSlash(new URL(trimmed || '.', location.href).href);
  return withSlash(trimmed);
}

function normalizeTileHosts(inputs: readonly TTileHostInput[]): readonly INormalizedTileHost[] {
  const used = new Set<string>();
  return inputs.map((input, index) => {
    const rawUrl = typeof input === 'string' ? input : input.url;
    const requestedKey = typeof input === 'string' ? undefined : input.key?.trim();
    let key = requestedKey && !used.has(requestedKey) ? requestedKey : `host-${index}`;
    while (used.has(key)) key = `${key}_${index}`;
    used.add(key);
    return { key, url: normalizeHostUrl(rawUrl) };
  });
}

function canonicalSpecifierKey(raw: string): string {
  const dep = parseDepId(raw);
  return dep ? dep.specifier : raw;
}

function buildSubstitutions(extra?: Readonly<Record<string, unknown>>): ReadonlyMap<string, Record<string, unknown>> {
  const entries: ReadonlyArray<readonly [string, unknown]> = [
    ['react', reactModule], ['react/jsx-runtime', reactJsxRuntime], ['react/jsx-dev-runtime', reactJsxDevRuntime],
    ['@mosetta/react', mosettaReact], ['@mosetta/core', mosettaCore], ['@mosetta/di', mosettaDi],
    ['@mosetta/runtime', mosettaRuntime], ['@mosetta/runtime/client', mosettaRuntimeClient],
    ...Object.entries(extra ?? {}),
  ];
  const map = new Map<string, Record<string, unknown>>();
  for (const [specifier, mod] of entries) map.set(canonicalSpecifierKey(specifier), (mod ?? {}) as Record<string, unknown>);
  return map;
}

function collectRefsForTree(tree: IMosaicEnvelope, base: string): { readonly bases: Map<string, string>; readonly lazy: Set<string> } {
  const roots = tree.reference ? [tree] : (tree.children ?? []);
  const bases = new Map<string, string>();
  const lazy = new Set<string>();
  for (const root of roots) {
    const sub = collectTreeRefs(root, base);
    for (const [ref, pb] of sub.bases) {
      if (!bases.has(ref)) {
        bases.set(ref, pb);
        if (sub.lazy.has(ref)) lazy.add(ref);
      }
    }
  }
  if (tree.fallback && !bases.has(tree.fallback)) bases.set(tree.fallback, base);
  return { bases, lazy };
}

async function fetchHostCatalog(
  host: INormalizedTileHost,
  fetchImpl: typeof fetch | undefined,
): Promise<ITileHostDescriptors<TCatalogEntry>> {
  if (!fetchImpl) return { key: host.key, public: [], private: [] };
  try {
    const response = await fetchImpl(`${host.url}modules.json`);
    if (!response.ok) return { key: host.key, public: [], private: [] };
    const parsed: unknown = await response.json();
    return { key: host.key, public: Array.isArray(parsed) ? (parsed as TCatalogEntry[]) : [], private: [] };
  } catch {
    // fallback: unreachable or malformed modules.json degrades to per-tile discovery in TileCatalogIndex
    return { key: host.key, public: [], private: [] };
  }
}

/**
 * Standalone browser tiles holder for embedding Mosetta blueprints inside an external React SPA.
 */
export class MosaicTilesHolder implements IMosaicTilesHolder {
  readonly moduleLoader: IModuleLoader;

  private readonly rt: IHolderRuntime;

  constructor(options: IMosaicHolderOptions) {
    const hosts = normalizeTileHosts(options.tileHosts);
    const base = hosts[0]?.url
      ?? (typeof location !== 'undefined' && location.href ? withSlash(new URL('.', location.href).href) : 'https://localhost/');
    const fetchImpl = options.fetch
      ?? (typeof globalThis.fetch === 'function' ? (...args: Parameters<typeof fetch>) => globalThis.fetch(...args) : undefined);

    const sources: Record<string, string> = {};
    for (const host of hosts) sources[host.key] = host.url;
    const realmCatalog: Record<string, ITileDescriptor> = {};
    const placed: Record<string, string> = {};
    const baseOf = (id: string): string | undefined => {
      const entry = realmCatalog[id];
      if (entry?.provider) return sources[entry.provider];
      return placed[id] ?? (entry ? base : undefined);
    };

    this.moduleLoader = createModuleLoader({
      base,
      config: options.versions,
      integrityOf: (id: string) => realmCatalog[id]?.integrity,
      baseOf,
      substitutions: buildSubstitutions(options.substitutions),
      loadScript: typeof document !== 'undefined' ? createBrowserScriptLoader() : undefined,
    });
    const catalog = new TileCatalogIndex({ base, realmCatalog, sources, placed, fetchImpl });
    const styles = typeof document !== 'undefined' ? new StylesheetInjector(catalog, document) : null;
    this.moduleLoader.setBeforeLoad((id: string, parentUrl?: string) => {
      if (this.moduleLoader.resolve(id, parentUrl).startsWith(SUB_PREFIX)) return;
      return catalog.ensureDescriptorBeforeLoad(id, parentUrl);
    });
    const loader = createTileLoader(this.moduleLoader, (ref: string, pb: string) => {
      const parsed = parseBlueprintRef(ref);
      return catalog.artifactUrl(ref, parsed ? tileArtifactFilename(parsed.tile, parsed.facet) : `${ref}.js`, pb);
    });
    this.rt = {
      hosts, base, fetchImpl, catalog, styles, loader,
      refBases: new Map(), handedOver: new Set(), handing: new Map(),
      catalogPromise: null, warnings: [],
    };
  }

  get warnings(): readonly string[] {
    return this.rt.warnings;
  }

  ensureCatalog(): Promise<void> {
    if (!this.rt.catalogPromise) this.rt.catalogPromise = this.loadAndMergeCatalogs();
    return this.rt.catalogPromise;
  }

  isPrepared(tree: IPageNode): boolean {
    const { bases, lazy } = collectRefsForTree(tree, this.rt.base);
    for (const ref of bases.keys()) {
      if (!lazy.has(ref) && !this.rt.handedOver.has(ref)) return false;
    }
    return true;
  }

  getModule(ref: string): ILoadedTile | undefined {
    return this.rt.handedOver.has(ref) ? this.rt.loader.get(ref) : undefined;
  }

  loadModule(ref: string, providerBase?: string): Promise<ILoadedTile> {
    const ready = this.getModule(ref);
    if (ready && !ready.error) return Promise.resolve(ready);
    const pending = this.rt.handing.get(ref);
    if (pending) return pending;
    const handover = this.executeHandover(ref, providerBase);
    this.rt.handing.set(ref, handover);
    return handover;
  }

  async prepare(page: IMosaicEnvelope): Promise<void> {
    await this.ensureCatalog();
    this.rt.catalog.mergePage(page);
    const { bases, lazy } = collectRefsForTree(page, this.rt.base);
    for (const [ref, pb] of bases) {
      if (!this.rt.refBases.has(ref)) this.rt.refBases.set(ref, pb);
    }
    const eager = [...bases].filter(([ref]) => !lazy.has(ref));
    await Promise.all(eager.map(([ref, pb]) => (
      this.rt.styles ? this.rt.styles.ensureCss(ref, pb) : (!this.rt.catalog.hasKnown(ref) ? this.rt.catalog.entityOf(ref, pb) : Promise.resolve())
    )));
    for (const [ref] of eager) this.rt.loader.forget(ref);
    await Promise.all(eager.map(([ref, pb]) => this.rt.loader.load(ref, pb)));
    for (const [ref] of eager) this.rt.handedOver.add(ref);
  }

  private async loadAndMergeCatalogs(): Promise<void> {
    if (this.rt.hosts.length === 0) return;
    const parts = await Promise.all(this.rt.hosts.map((host) => fetchHostCatalog(host, this.rt.fetchImpl)));
    const merged = mergeTileHosts(parts);
    this.rt.warnings = merged.warnings;
    const catalogSlice: Record<string, ITileDescriptor> = {};
    for (const entity of merged.public.entities) {
      if (entity.id) catalogSlice[entity.id] = entity;
    }
    this.rt.catalog.mergePage({ catalog: catalogSlice });
  }

  private async executeHandover(ref: string, providerBase?: string): Promise<ILoadedTile> {
    try {
      await this.ensureCatalog();
      const asked = providerBase || this.rt.refBases.get(ref) || this.rt.base;
      if (!this.rt.catalog.hasKnown(ref)) await this.rt.catalog.entityOf(ref, asked);
      const target = this.rt.catalog.sourceBaseOf(ref, asked);
      this.rt.loader.forget(ref);
      if (this.rt.styles && !this.rt.catalog.hasRealmEntry(ref)) await this.rt.styles.ensureCss(ref, target);
      const [, loaded] = await Promise.all([
        this.rt.styles ? this.rt.styles.ensureCss(ref, target) : Promise.resolve(),
        this.rt.loader.load(ref, target),
      ]);
      this.rt.handedOver.add(ref);
      return loaded;
    } finally {
      this.rt.handing.delete(ref);
    }
  }
}
