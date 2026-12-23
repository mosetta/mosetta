import type { ITileDescriptorLike } from '@mosetta/core/internal';
import { parseReleaseManifest, parseStoreIndex, STORE_INDEX_KEY } from '@mosetta/core/catalog';
import type { IStoreIndex } from '@mosetta/core/catalog';

export interface IStoreGetHandle {
  get(key: string): Promise<Response>;
  conditionalGet?(key: string, etag: string | null): Promise<Response>;
  urlFor?(key: string): string;
}

export interface IStoreIndexCacheEntry {
  readonly etag: string;
  readonly index: IStoreIndex;
}

export interface IStoreCatalogCaches {
  /** Count completed index checks without exposing URLs or validators. */
  readonly onIndex?: (status: number) => void;
  /** Optional ETag cache for `index.json` via conditional GET (304 skips JSON parse). */
  readonly indexCache?: Map<string, IStoreIndexCacheEntry>;
  /** Optional cache for immutable `<pkg>@<ver>/manifest.json` release artifacts keyed by URL (only populated when server sends ETag). */
  readonly manifestCache?: Map<string, readonly ITileDescriptorLike[]>;
}

const MAX_CATALOG_CACHE_ENTRIES = 256;

function setBoundedCache<K, V>(cache: Map<K, V>, key: K, value: V): void {
  if (cache.size >= MAX_CATALOG_CACHE_ENTRIES && !cache.has(key)) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

async function parseFreshIndex(
  res: Response,
  indexUrl: string | null,
  indexCache?: Map<string, IStoreIndexCacheEntry>,
): Promise<{ readonly index: IStoreIndex | null; readonly etag: string | null; readonly missing?: boolean }> {
  if (res.status === 404) {
    await res.body?.cancel();
    if (indexUrl) indexCache?.delete(indexUrl);
    return { index: null, etag: null, missing: true };
  }
  if (!res.ok) {
    await res.body?.cancel();
    return { index: null, etag: null };
  }
  const etag = res.headers.get('ETag');
  const index = parseStoreIndex(await res.json());
  if (!index) return { index: null, etag: null };
  if (indexUrl && etag && indexCache) setBoundedCache(indexCache, indexUrl, { etag, index });
  return { index, etag };
}

/** Reads `index.json`, using `If-None-Match` when a cached ETag and `conditionalGet` are available. */
export async function readStoreIndexCached(
  handle: IStoreGetHandle,
  caches: IStoreCatalogCaches,
): Promise<{ readonly index: IStoreIndex | null; readonly etag: string | null; readonly missing?: boolean }> {
  const indexUrl = handle.urlFor?.(STORE_INDEX_KEY) ?? null;
  const known = indexUrl ? caches.indexCache?.get(indexUrl) : undefined;
  const res = handle.conditionalGet && known
    ? await handle.conditionalGet(STORE_INDEX_KEY, known.etag)
    : await handle.get(STORE_INDEX_KEY);
  caches.onIndex?.(res.status);
  if (res.status === 304 && known) {
    await res.body?.cancel();
    return { index: known.index, etag: known.etag };
  }
  return parseFreshIndex(res, indexUrl, caches.indexCache);
}

/** Reads an immutable `<pkg>@<ver>/manifest.json` release artifact, caching by URL only when the store provides an index ETag. */
export async function readReleaseManifestCached<T extends ITileDescriptorLike>(
  handle: IStoreGetHandle,
  key: string,
  manifestCache?: Map<string, readonly ITileDescriptorLike[]>,
): Promise<readonly T[] | null> {
  const url = handle.urlFor?.(key) ?? null;
  if (url && manifestCache) {
    const hit = manifestCache.get(url);
    if (hit) return hit as readonly T[];
  }
  const mRes = await handle.get(key);
  if (mRes.status === 404) {
    await mRes.body?.cancel();
    return [];
  }
  if (!mRes.ok) {
    await mRes.body?.cancel();
    return null;
  }
  const entities = parseReleaseManifest<T>(await mRes.json())?.entities ?? null;
  if (url && entities && manifestCache) setBoundedCache(manifestCache, url, entities);
  return entities;
}
