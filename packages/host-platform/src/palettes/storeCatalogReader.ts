// Portable three-tier catalog reader (`index.json` + `<pkg>@<ver>/manifest.json` + `deps/index.json`)
// and lazy per-tile `<tileBase>.component.json` settings loader for @mosetta/host-platform.
import { mergeTileHosts } from '@mosetta/core/internal';
import type { ITileDescriptorLike } from '@mosetta/core/internal';
import {
  DEPS_INDEX_KEY,
  extractPackageVersionsFromRefs,
  parseDepsIndex,
  parseStoreIndex,
  releasedIdsFromIndexes,
  releaseManifestKeyOf,
  STORE_INDEX_KEY,
} from '@mosetta/core/catalog';
import type { IStoreIndex } from '@mosetta/core/catalog';
import { parseBlueprintRef, tileArtifactPath } from '@mosetta/core/naming';
import type { ICatalogSettingsEntry } from '@mosetta/settings/check';
import { StoreConnectors, tileHostsOf } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { readReleaseManifestCached, readStoreIndexCached } from './storeCatalogCache';
import type { IStoreCatalogCaches, IStoreGetHandle, IStoreIndexCacheEntry } from './storeCatalogCache';

export type { IStoreCatalogCaches, IStoreGetHandle, IStoreIndexCacheEntry };

export interface IReadStoreCatalogOptions extends IStoreCatalogCaches {
  readonly allowedPalettes?: ReadonlySet<string> | null;
  readonly neededVersions?: ReadonlyMap<string, ReadonlySet<string>> | null;
  readonly validatedIndex?: IStoreIndexCacheEntry;
  readonly includePrefabs?: boolean;
  readonly allowMissing?: boolean;
}

export function allowedPalettesOf(
  providers: readonly IStoreConnector[],
  source: string,
  store: 'public-code' | 'private-code',
): ReadonlySet<string> | null {
  const matched = providers.filter((p) => (p.source ?? 'host') === source && p.store === store);
  const lists = matched.map((p) => p.palettes).filter((list): list is readonly string[] => Array.isArray(list));
  return lists.length > 0 ? new Set(lists.flat()) : null;
}

function versionsForPalette(
  pkg: string,
  entry: IStoreIndex['palettes'][string],
  neededVersions: ReadonlyMap<string, ReadonlySet<string>> | null | undefined,
): string[] {
  if (!neededVersions) return [...new Set([entry.latest, ...entry.versions])].filter(Boolean);
  const picked = new Set<string>();
  if (entry.latest) picked.add(entry.latest);
  for (const ver of neededVersions.get(pkg) ?? []) {
    if (entry.versions.includes(ver)) picked.add(ver);
  }
  return [...picked];
}

function collectStoreManifestKeys(index: IStoreIndex, options: IReadStoreCatalogOptions): string[] {
  const keys: string[] = [];
  for (const [pkg, entry] of Object.entries(index.palettes)) {
    if (options.allowedPalettes && !options.allowedPalettes.has(pkg)) continue;
    for (const ver of versionsForPalette(pkg, entry, options.neededVersions)) {
      keys.push(releaseManifestKeyOf(pkg, ver));
    }
  }
  return keys;
}

function appendIndexPrefabs<T extends ITileDescriptorLike>(
  byId: Map<string, T>,
  index: IStoreIndex,
  allowed: ReadonlySet<string> | null | undefined,
): void {
  for (const prefab of Object.values(index.prefabs ?? {})) {
    const ns = prefab?.reference?.namespace;
    if (allowed && ns && !allowed.has(ns)) continue;
    if (prefab?.id && !byId.has(prefab.id)) {
      byId.set(prefab.id, { id: prefab.id, reference: prefab.reference, assets: [], dependencies: [] } as unknown as T);
    }
  }
}

/** A missing optional index contributes no descriptors. A missing manifest
 * remains an uncached empty list so the next load can observe its arrival. */
export interface IStoreManifestSet<T extends ITileDescriptorLike> {
  readonly index: IStoreIndex | null;
  readonly manifests: readonly (readonly T[])[];
}

export function mergeStoreManifests<T extends ITileDescriptorLike>(
  { manifests, index }: IStoreManifestSet<T>,
  options: IReadStoreCatalogOptions = {},
): T[] {
  const byId = new Map<string, T>();
  for (const list of manifests) {
    for (const entity of list) {
      if (entity?.id && !byId.has(entity.id)) byId.set(entity.id, entity);
    }
  }
  if (index && options.includePrefabs) appendIndexPrefabs(byId, index, options.allowedPalettes);
  return [...byId.values()];
}

/** Check every mutable index before using the selected immutable manifest arrays. */
export async function readStoreManifests<T extends ITileDescriptorLike = ITileDescriptorLike>(
  handle: IStoreGetHandle,
  options: IReadStoreCatalogOptions,
): Promise<IStoreManifestSet<T> | null> {
  const loaded: Awaited<ReturnType<typeof readStoreIndexCached>> = options.validatedIndex ?? await readStoreIndexCached(handle, options);
  if (!loaded.index) return loaded.missing && options.allowMissing ? { index: null, manifests: [] } : null;
  const manifestKeys = collectStoreManifestKeys(loaded.index, options);
  // Only consult/populate immutable release manifest cache when the store itself signals ETag-backed versioning.
  const manifestCache = loaded.etag ? options.manifestCache : undefined;
  const manifests = await Promise.all(
    manifestKeys.map((key) => readReleaseManifestCached<T>(handle, key, manifestCache)),
  );
  return manifests.every(list => list !== null) ? { index: loaded.index, manifests } : null;
}

/** Reads `index.json` + matching `<pkg>@<ver>/manifest.json` files from a single code store handle. */
export async function readStoreCatalog<T extends ITileDescriptorLike = ITileDescriptorLike>(
  handle: IStoreGetHandle,
  options: IReadStoreCatalogOptions = {},
): Promise<T[] | null> {
  const loaded = await readStoreManifests<T>(handle, options);
  return loaded && mergeStoreManifests(loaded, options);
}

/** Reads released palette version IDs and shared dependency IDs from `index.json` + `deps/index.json`. */
export async function readStoreReleasedIds(handle: IStoreGetHandle): Promise<string[]> {
  const [idxRes, depsRes] = await Promise.all([handle.get(STORE_INDEX_KEY), handle.get(DEPS_INDEX_KEY)]);
  const idx = idxRes.ok ? parseStoreIndex(await idxRes.json().catch(() => null)) : (await idxRes.body?.cancel(), null);
  const deps = depsRes.ok ? parseDepsIndex(await depsRes.json().catch(() => null)) : (await depsRes.body?.cancel(), null);
  return [...releasedIdsFromIndexes(idx, deps)];
}

/** Fetches released IDs from a public store base URL (`<base>index.json` + `<base>deps/index.json`). */
export async function fetchUrlReleasedIds(baseUrl: string, fetchImpl: typeof fetch = fetch): Promise<string[]> {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  return readStoreReleasedIds({ get: (key) => fetchImpl(`${base}${key}`) });
}

async function fetchCachedTileSettings(options: {
  readonly handle: IStoreGetHandle;
  readonly cache: Map<string, unknown>;
  readonly cacheKey: string;
  readonly jsonKey: string;
}): Promise<unknown> {
  const { handle, cache, cacheKey, jsonKey } = options;
  if (cache.has(cacheKey)) return cache.get(cacheKey);
  try {
    const res = await handle.get(jsonKey);
    if (!res.ok) {
      await res.body?.cancel();
      return undefined;
    }
    const full = (await res.json()) as { settings?: unknown };
    cache.set(cacheKey, full?.settings);
    return full?.settings;
  } catch {
    // fallback: unreachable per-tile descriptor leaves settings unchecked rather than crashing validation
    return undefined;
  }
}

/**
 * Lazily fetches `<tileBase>.component.json` for referenced component descriptors that declare
 * `hasSettings: true`, merging full `settings` schemas onto the returned entries for `blockSchemas`.
 */
export async function enrichDescriptorsWithSettings<T extends ITileDescriptorLike & { readonly hasSettings?: boolean; readonly settings?: unknown }>(
  providers: readonly IStoreConnector[],
  descriptors: readonly T[],
  options: { readonly refs?: readonly string[]; readonly fetchImpl?: typeof fetch; readonly cache?: Map<string, unknown> } = {},
): Promise<(T & ICatalogSettingsEntry)[]> {
  const stores = new StoreConnectors(providers, options.fetchImpl);
  const wantedCanon = options.refs ? new Set<string>() : null;
  for (const ref of options.refs ?? []) {
    wantedCanon!.add(ref);
    const parsed = parseBlueprintRef(ref);
    if (parsed) wantedCanon!.add(`${parsed.pkg}@${parsed.version}/${parsed.tile}/${parsed.facet}`);
  }
  const cache = options.cache ?? new Map<string, unknown>();
  const defaultHost = tileHostsOf(providers)[0] ?? 'host';
  return Promise.all(descriptors.map(async (desc): Promise<T & ICatalogSettingsEntry> => {
    if (desc.settings !== undefined || desc.hasSettings !== true) return desc as T & ICatalogSettingsEntry;
    if (wantedCanon && !wantedCanon.has(desc.id)) return desc as T & ICatalogSettingsEntry;
    const jsonKey = tileArtifactPath(desc.id, 'json');
    const hostKey = desc.provider ?? defaultHost;
    const handle = jsonKey ? stores.pickIn(hostKey, 'public-code', 'get') : null;
    if (!jsonKey || !handle) return desc as T & ICatalogSettingsEntry;
    const settings = await fetchCachedTileSettings({ handle, cache, cacheKey: `${hostKey}|${jsonKey}`, jsonKey });
    return settings !== undefined ? { ...desc, settings } as T & ICatalogSettingsEntry : desc as T & ICatalogSettingsEntry;
  }));
}

/** Loads merged public descriptors across all configured tile hosts for a set of page references. */
export async function loadMergedPublicDescriptors<T extends ITileDescriptorLike>(
  providers: readonly IStoreConnector[],
  options: { readonly refs?: readonly string[]; readonly fetchImpl?: typeof fetch; readonly allowMissingSecondary?: boolean } = {},
): Promise<readonly T[] | null> {
  const stores = new StoreConnectors(providers, options.fetchImpl);
  const needed = options.refs ? extractPackageVersionsFromRefs(options.refs) : null;
  const parts = await Promise.all(tileHostsOf(providers).map(async (key, index) => {
    const handle = stores.pickIn(key, 'public-code', 'get');
    if (!handle) return null;
    const list = await readStoreCatalog<T>(handle, {
      allowedPalettes: allowedPalettesOf(providers, key, 'public-code'),
      neededVersions: needed,
      includePrefabs: true,
      allowMissing: options.allowMissingSecondary === true && index > 0,
    });
    return list ? { key, public: list, private: [] as T[] } : null;
  }));
  if (parts.some((p) => p === null)) return null;
  return mergeTileHosts(parts as { key: string; public: T[]; private: T[] }[]).public.entities;
}
