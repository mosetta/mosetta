// Three-tier catalog (`index.json` + `<pkg>@<ver>/manifest.json`) and draft pool loaders for CatalogService.
import type { IModuleDescriptor } from '@mosetta/content';
import {
  parseReleaseManifest,
  parseStoreIndex,
  releaseManifestKeyOf,
  STORE_INDEX_KEY,
} from '@mosetta/runtime/catalog';
import type { IStoreIndex } from '@mosetta/runtime/catalog';
import type { ITileHostBase } from '@mosetta/server-action/server';
import { EditorRequestError } from '../../src/errors';
import type { IPaletteDraft, IPaletteDrafts } from './contentCommon';

export type TManifestCache = Map<string, Promise<readonly IModuleDescriptor[] | null>>;

function readCachedManifest(
  url: string,
  fetchImpl: typeof fetch,
  cache: TManifestCache,
): Promise<readonly IModuleDescriptor[] | null> {
  let pending = cache.get(url);
  if (!pending) {
    pending = (async () => {
      const res = await fetchImpl(url);
      if (res.status === 404) {
        await res.body?.cancel();
        return [];
      }
      if (!res.ok) {
        await res.body?.cancel();
        return null;
      }
      return parseReleaseManifest<IModuleDescriptor>(await res.json())?.entities ?? null;
    })().catch(() => null);
    cache.set(url, pending);
    void pending.then((v) => {
      if (v === null) cache.delete(url);
    });
  }
  return pending;
}

function manifestKeysFromIndex(
  storeIndex: IStoreIndex,
  allowed: ReadonlySet<string> | null,
  needed: ReadonlyMap<string, ReadonlySet<string>> | null,
): string[] {
  const keys: string[] = [];
  for (const [pkg, entry] of Object.entries(storeIndex.palettes)) {
    if (allowed && !allowed.has(pkg)) continue;
    const versions = new Set<string>();
    if (entry.latest) versions.add(entry.latest);
    for (const ver of needed?.get(pkg) ?? []) {
      if (entry.versions.includes(ver)) versions.add(ver);
    }
    for (const ver of versions) keys.push(releaseManifestKeyOf(pkg, ver));
  }
  return keys;
}

function mergeManifestLists(
  lists: readonly (readonly IModuleDescriptor[] | null)[],
  storeIndex: IStoreIndex,
  allowed: ReadonlySet<string> | null,
): IModuleDescriptor[] {
  const byId = new Map<string, IModuleDescriptor>();
  for (const entity of lists.flat()) {
    if (entity?.id && !byId.has(entity.id)) byId.set(entity.id, entity);
  }
  for (const prefab of Object.values(storeIndex.prefabs ?? {})) {
    const ns = prefab?.reference?.namespace;
    if (allowed && ns && !allowed.has(ns)) continue;
    if (prefab?.id && !byId.has(prefab.id)) {
      byId.set(prefab.id, { id: prefab.id, reference: prefab.reference, assets: [], dependencies: [] });
    }
  }
  return [...byId.values()];
}

/** Loads a single tile host's `index.json` and matching release manifests. */
export async function loadHostThreeTierCatalog(options: {
  readonly host: ITileHostBase;
  readonly index: number;
  readonly needed: ReadonlyMap<string, ReadonlySet<string>> | null;
  readonly fetchImpl: typeof fetch;
  readonly manifestCache: TManifestCache;
}): Promise<{ readonly key: string; readonly public: IModuleDescriptor[]; readonly private: IModuleDescriptor[] }> {
  const { host, index, needed, fetchImpl, manifestCache } = options;
  const res = await fetchImpl(`${host.publicBase}${STORE_INDEX_KEY}`);
  if (!res.ok) {
    await res.body?.cancel();
    if (index === 0) throw new EditorRequestError(`catalog fetch failed: ${res.status}`, res.status);
    if (res.status !== 404) console.warn(`[mosetta editor] tile host ${host.key} answered ${res.status} — its tiles are not offered`);
    return { key: host.key, public: [], private: [] };
  }
  const storeIndex = parseStoreIndex(await res.json());
  if (!storeIndex) {
    if (index === 0) throw new EditorRequestError('catalog index is malformed', 502);
    return { key: host.key, public: [], private: [] };
  }
  const allowed = host.palettes?.length ? new Set(host.palettes) : null;
  const keys = manifestKeysFromIndex(storeIndex, allowed, needed);
  const lists = await Promise.all(keys.map((k) => readCachedManifest(`${host.publicBase}${k}`, fetchImpl, manifestCache)));
  return { key: host.key, public: mergeManifestLists(lists, storeIndex, allowed), private: [] };
}

function collectDraftsInto(
  pool: { drafts?: unknown },
  host: { readonly key: string; readonly allowed: ReadonlySet<string> },
  byPalette: Map<string, IPaletteDraft[]>,
): void {
  const fallback = host.allowed.size === 1 ? [...host.allowed][0] : host.key;
  const raw = Array.isArray(pool.drafts) ? (pool.drafts as (IPaletteDraft & { pkg?: string })[]) : [];
  for (const item of raw) {
    if (typeof item?.id !== 'string' || !item.id.length || typeof item.version !== 'string' || !Array.isArray(item.blocks)) continue;
    const brand = typeof item.pkg === 'string' && item.pkg ? item.pkg : fallback;
    if (host.allowed.size > 0 && !host.allowed.has(brand)) continue;
    const list = byPalette.get(brand) ?? [];
    list.push(item);
    byPalette.set(brand, list);
  }
}

/** Loads draft pools across deduplicated project stores and groups entries by palette `pkg`. */
export async function loadGroupedDraftPools(
  hosts: readonly ITileHostBase[],
  fetchImpl: typeof fetch,
): Promise<IPaletteDrafts[]> {
  const uniqueHosts = new Map<string, { readonly key: string; readonly publicBase: string; readonly allowed: Set<string> }>();
  for (const host of hosts) {
    const held = uniqueHosts.get(host.publicBase) ?? { key: host.key, publicBase: host.publicBase, allowed: new Set<string>() };
    for (const brand of host.palettes?.length ? host.palettes : [host.key]) held.allowed.add(brand);
    uniqueHosts.set(host.publicBase, held);
  }
  const byPalette = new Map<string, IPaletteDraft[]>();
  await Promise.all([...uniqueHosts.values()].map(async (host) => {
    try {
      const res = await fetchImpl(`${host.publicBase}drafts/pool.json`);
      if (!res.ok) {
        await res.body?.cancel();
        return;
      }
      collectDraftsInto((await res.json()) as { drafts?: unknown }, host, byPalette);
    } catch {
      // fallback: a palette host without a readable draft pool contributes no drafts
    }
  }));
  return [...byPalette.entries()].map(([palette, drafts]) => ({
    palette,
    drafts: drafts.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0)),
  }));
}
