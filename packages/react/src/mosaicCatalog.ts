// Three-tier browser catalog state (`index.json` + on-demand `<pkg>@<ver>/manifest.json`) for MosaicTilesHolder.
import { mergeTileHosts } from '@mosetta/core/internal';
import type { ITileDescriptorLike, ITileHostDescriptors } from '@mosetta/core/internal';
import {
  extractPackageVersionsFromRefs,
  parseReleaseManifest,
  parseStoreIndex,
  releaseManifestKeyOf,
  STORE_INDEX_KEY,
} from '@mosetta/core/catalog';
import type { IStoreIndex } from '@mosetta/core/catalog';
import type { ITileDescriptor, TileCatalogIndex } from '@mosetta/runtime/bootstrap';

export interface INormalizedTileHost {
  readonly key: string;
  readonly url: string;
}

type TCatalogEntry = ITileDescriptor & ITileDescriptorLike;

async function fetchStoreIndex(host: INormalizedTileHost, fetchImpl: typeof fetch | undefined): Promise<IStoreIndex | null> {
  if (!fetchImpl) return null;
  try {
    const response = await fetchImpl(`${host.url}${STORE_INDEX_KEY}`);
    if (!response.ok) return null;
    return parseStoreIndex(await response.json());
  } catch {
    // fallback: unreachable or malformed index.json degrades to per-tile discovery in TileCatalogIndex
    return null;
  }
}

async function fetchReleaseManifest(url: string, fetchImpl: typeof fetch | undefined): Promise<readonly TCatalogEntry[]> {
  if (!fetchImpl) return [];
  try {
    const response = await fetchImpl(url);
    if (!response.ok) return [];
    return parseReleaseManifest<TCatalogEntry>(await response.json())?.entities ?? [];
  } catch {
    // fallback: unreachable release manifest degrades to per-tile discovery in TileCatalogIndex
    return [];
  }
}

/** Loads `index.json` once per host and fetches immutable release manifests lazily for referenced tile versions. */
export class MosaicCatalogLoader {
  private readonly hostIndexes = new Map<string, IStoreIndex>();

  private readonly hostEntities = new Map<string, Map<string, TCatalogEntry>>();

  private readonly loadedManifests = new Set<string>();

  private indexesPromise: Promise<void> | null = null;

  warnings: readonly string[] = [];

  constructor(
    private readonly hosts: readonly INormalizedTileHost[],
    private readonly catalog: TileCatalogIndex,
    private readonly fetchImpl: typeof fetch | undefined,
  ) {}

  async ensure(refs?: Iterable<string>): Promise<void> {
    if (this.hosts.length === 0) return;
    if (!this.indexesPromise) this.indexesPromise = this.loadIndexes();
    await this.indexesPromise;
    await this.loadManifestsFor(refs ? extractPackageVersionsFromRefs(refs) : null);
  }

  private async loadIndexes(): Promise<void> {
    const results = await Promise.all(this.hosts.map(async (host) => ({
      host,
      index: await fetchStoreIndex(host, this.fetchImpl),
    })));
    for (const { host, index } of results) {
      if (index) this.hostIndexes.set(host.key, index);
    }
  }

  private async loadManifestsFor(needed: Map<string, Set<string>> | null): Promise<void> {
    const tasks: Promise<void>[] = [];
    for (const host of this.hosts) {
      const index = this.hostIndexes.get(host.key);
      if (!index) continue;
      for (const [pkg, entry] of Object.entries(index.palettes)) {
        const versions = needed
          ? [...(needed.get(pkg) ?? [])].filter((v) => entry.versions.includes(v))
          : (entry.latest ? [entry.latest] : []);
        for (const ver of versions) {
          const manifestKey = releaseManifestKeyOf(pkg, ver);
          const loadKey = `${host.key}|${manifestKey}`;
          if (this.loadedManifests.has(loadKey)) continue;
          this.loadedManifests.add(loadKey);
          tasks.push(this.fetchAndStore(host, manifestKey));
        }
      }
    }
    if (tasks.length === 0) return;
    await Promise.all(tasks);
    this.remerge();
  }

  private async fetchAndStore(host: INormalizedTileHost, manifestKey: string): Promise<void> {
    const entities = await fetchReleaseManifest(`${host.url}${manifestKey}`, this.fetchImpl);
    const map = this.hostEntities.get(host.key) ?? new Map<string, TCatalogEntry>();
    for (const entity of entities) {
      if (entity?.id && !map.has(entity.id)) map.set(entity.id, entity);
    }
    this.hostEntities.set(host.key, map);
  }

  private remerge(): void {
    const parts: ITileHostDescriptors<TCatalogEntry>[] = this.hosts.map((host) => ({
      key: host.key,
      public: [...(this.hostEntities.get(host.key)?.values() ?? [])],
      private: [],
    }));
    const merged = mergeTileHosts(parts);
    this.warnings = merged.warnings;
    const catalogSlice: Record<string, ITileDescriptor> = {};
    for (const entity of merged.public.entities) {
      if (entity.id) catalogSlice[entity.id] = entity;
    }
    this.catalog.mergePage({ catalog: catalogSlice });
  }
}
