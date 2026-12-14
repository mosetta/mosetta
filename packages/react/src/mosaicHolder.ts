import * as reactModule from 'react';
import * as reactJsxRuntime from 'react/jsx-runtime';
import * as reactJsxDevRuntime from 'react/jsx-dev-runtime';
import * as mosettaCore from '@mosetta/core';
import * as mosettaCoreInternal from '@mosetta/core/internal';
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
import { MosaicCatalogLoader } from './mosaicCatalog';
import type { INormalizedTileHost } from './mosaicCatalog';
import * as mosettaReact from './react';
import * as mosettaReactEditor from './editor';
import * as mosettaReactInternal from './internal';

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
  ensureCatalog(refs?: Iterable<string>): Promise<void>;
  isPrepared(tree: IPageNode): boolean;
}

interface IHolderRuntime {
  readonly base: string;
  readonly catalog: TileCatalogIndex;
  readonly catalogLoader: MosaicCatalogLoader;
  readonly styles: StylesheetInjector | null;
  readonly loader: ITileLoader;
  readonly refBases: Map<string, string>;
  readonly handedOver: Set<string>;
  readonly handing: Map<string, Promise<ILoadedTile>>;
}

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
    ['@mosetta/react', mosettaReact], ['@mosetta/react/editor', mosettaReactEditor], ['@mosetta/react/internal', mosettaReactInternal],
    ['@mosetta/core', mosettaCore], ['@mosetta/core/internal', mosettaCoreInternal], ['@mosetta/di', mosettaDi],
    ['@mosetta/runtime', mosettaRuntime], ['@mosetta/runtime/client', mosettaRuntimeClient],
    ...Object.entries(extra ?? {}),
  ];
  const map = new Map<string, Record<string, unknown>>();
  for (const [specifier, mod] of entries) map.set(canonicalSpecifierKey(specifier), (mod ?? {}) as Record<string, unknown>);
  return map;
}

function addExtensionRefs(extensions: IMosaicEnvelope['extensions'], bases: Map<string, string>, base: string): void {
  if (!extensions || typeof extensions !== 'object') return;
  for (const entries of Object.values(extensions)) {
    for (const entry of entries ?? []) {
      if (entry?.reference && !bases.has(entry.reference)) bases.set(entry.reference, base);
    }
  }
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
  addExtensionRefs(tree.extensions, bases, base);
  return { bases, lazy };
}

/**
 * Standalone browser tiles holder for embedding Mosetta blueprints inside an external React SPA.
 * Reads `index.json` once per tile host and fetches only the `<pkg>@<ver>/manifest.json` releases
 * actually referenced by the rendered blueprints.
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
    const catalogLoader = new MosaicCatalogLoader(hosts, catalog, fetchImpl);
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
      base, catalog, catalogLoader, styles, loader,
      refBases: new Map(), handedOver: new Set(), handing: new Map(),
    };
  }

  get warnings(): readonly string[] {
    return this.rt.catalogLoader.warnings;
  }

  ensureCatalog(refs?: Iterable<string>): Promise<void> {
    return this.rt.catalogLoader.ensure(refs);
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
    const { bases, lazy } = collectRefsForTree(page, this.rt.base);
    await this.ensureCatalog(bases.keys());
    this.rt.catalog.mergePage(page);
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

  private async executeHandover(ref: string, providerBase?: string): Promise<ILoadedTile> {
    try {
      await this.ensureCatalog([ref]);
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
