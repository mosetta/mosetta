// Artifact downloading, dependency closure, and site-pages asset caching for remote pre-built palettes.
import { parseDepsIndex } from '@mosetta/core/catalog';
import type { ITileDescriptorLike } from '@mosetta/core/internal';
import { entityArtifactPath, isDepId, parseTileId } from '@mosetta/core/naming';
import { ctypeOf } from '../devServerTypes';
import type { DevTwinCacheStore, ICachedFileEntry } from './twinCache';
import { DevTwinError } from './twinErrors';

const MAX_ARTIFACT_BYTES = 16 * 1024 * 1024;
const SIMPLE_ASSET_RE = /^[A-Za-z0-9_.-]+\.(?:png|avif|gif|jpe?g|webp|svg|ico|woff2?|ttf|webm|mp4)$/i;
const PALETTE_ASSET_REF_RE = /mosetta-palette-asset:([a-f0-9]{64})\.(png|jpe?g|webp|svg|avif|gif)/g;
const DECODER = new TextDecoder();

export interface IPaletteEntity extends ITileDescriptorLike {
  readonly assets?: readonly string[];
  readonly dependencies?: readonly string[];
  readonly lazyDependencies?: readonly string[];
}

export async function fetchRemoteArtifactBytes(
  fetchImpl: typeof fetch,
  url: string,
  options: { readonly optional?: boolean; readonly headers?: Readonly<Record<string, string>> } = {},
): Promise<Uint8Array | null> {
  const res = await fetchImpl(url, { method: 'GET', headers: options.headers, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) {
    await res.body?.cancel();
    if (options.optional && (res.status === 404 || res.status === 403)) return null;
    throw new DevTwinError('TWIN_SYNC_FAILED', `GET ${url} returned HTTP ${res.status}`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > MAX_ARTIFACT_BYTES) {
    throw new DevTwinError('TWIN_SYNC_FAILED', `Artifact ${url} exceeds ${MAX_ARTIFACT_BYTES} bytes`);
  }
  return bytes;
}

export function collectPaletteDepEntities(entities: readonly IPaletteEntity[], rawDeps: unknown): IPaletteEntity[] {
  const deps = parseDepsIndex<IPaletteEntity>(rawDeps);
  if (!deps) return [];
  const queue = entities.flatMap((e) => [...(e.dependencies ?? []), ...(e.lazyDependencies ?? [])]);
  const selected = new Map<string, IPaletteEntity>();
  for (const id of queue) {
    if (!isDepId(id) || selected.has(id)) continue;
    const entry = deps.entries[id];
    if (!entry) continue;
    selected.set(id, entry);
    queue.push(...(entry.dependencies ?? []), ...(entry.lazyDependencies ?? []));
  }
  return [...selected.values()];
}

async function cacheOptionalPublicAsset(options: {
  readonly rel: string;
  readonly baseUrl: string;
  readonly contentType?: string;
  readonly cache: DevTwinCacheStore;
  readonly files: Record<string, ICachedFileEntry>;
  readonly fetchImpl: typeof fetch;
}): Promise<void> {
  const bytes = await fetchRemoteArtifactBytes(options.fetchImpl, new URL(options.rel, options.baseUrl).href, { optional: true });
  if (!bytes) return;
  const stored = options.cache.putBlob(bytes);
  const key = `public/${options.rel}`;
  options.files[key] = { key, ...stored, contentType: options.contentType ?? ctypeOf(options.rel) };
}

async function cachePublicSiblings(options: {
  readonly entity: IPaletteEntity;
  readonly relPath: string;
  readonly facet: string | undefined;
  readonly baseUrl: string;
  readonly cache: DevTwinCacheStore;
  readonly files: Record<string, ICachedFileEntry>;
  readonly fetchImpl: typeof fetch;
}): Promise<void> {
  const { entity, relPath, facet, baseUrl, cache, files, fetchImpl } = options;
  const folder = relPath.slice(0, relPath.lastIndexOf('/') + 1);
  for (const asset of entity.assets ?? []) {
    if (!SIMPLE_ASSET_RE.test(asset) || asset.startsWith('.')) continue;
    await cacheOptionalPublicAsset({ rel: `${folder}${asset}`, baseUrl, cache, files, fetchImpl });
  }
  if (facet === 'script') {
    await cacheOptionalPublicAsset({
      rel: `${folder}loader.js`, baseUrl, contentType: 'text/javascript; charset=utf-8', cache, files, fetchImpl,
    });
  }
  if (facet === 'component') {
    const settingsRel = entityArtifactPath(entity.id, 'json');
    if (settingsRel) {
      await cacheOptionalPublicAsset({
        rel: settingsRel, baseUrl, contentType: 'application/json; charset=utf-8', cache, files, fetchImpl,
      });
    }
  }
}

export async function downloadPaletteSideArtifacts(options: {
  readonly side: 'public' | 'private';
  readonly baseUrl: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly entities: readonly IPaletteEntity[];
  readonly cache: DevTwinCacheStore;
  readonly files: Record<string, ICachedFileEntry>;
  readonly fetchImpl: typeof fetch;
}): Promise<IPaletteEntity[]> {
  const { side, baseUrl, headers, entities, cache, files, fetchImpl } = options;
  const normalizedEntities: IPaletteEntity[] = [];
  for (const entity of entities) {
    const tile = parseTileId(entity.id);
    const relPath = tile?.facet === 'distribution' || tile?.facet === 'prefab' ? null : entityArtifactPath(entity.id);
    if (!relPath) {
      normalizedEntities.push(entity);
      continue;
    }
    const bytes = await fetchRemoteArtifactBytes(fetchImpl, new URL(relPath, baseUrl).href, { headers });
    const stored = cache.putBlob(bytes!, entity.integrity);
    const cacheKey = `${side}/${relPath}`;
    files[cacheKey] = { key: cacheKey, ...stored, contentType: ctypeOf(relPath) };
    normalizedEntities.push({ ...entity, integrity: stored.sri });
    if (side === 'public') {
      await cachePublicSiblings({ entity, relPath, facet: tile?.facet, baseUrl, cache, files, fetchImpl });
    }
  }
  return normalizedEntities;
}

export async function cachePaletteSitePagesAndAssets(options: {
  readonly palette: string;
  readonly version: string;
  readonly publicBase: string;
  readonly pagesBytes: Uint8Array;
  readonly cache: DevTwinCacheStore;
  readonly files: Record<string, ICachedFileEntry>;
  readonly fetchImpl: typeof fetch;
}): Promise<void> {
  const { palette, version, publicBase, pagesBytes, cache, files, fetchImpl } = options;
  const base = `${palette}@${version}`;
  const pagesKey = `public/${base}/site-pages.json`;
  files[pagesKey] = { key: pagesKey, ...cache.putBlob(pagesBytes), contentType: 'application/json; charset=utf-8' };
  for (const [, digest, ext] of DECODER.decode(pagesBytes).matchAll(PALETTE_ASSET_REF_RE)) {
    const rel = `${base}/site-assets/${digest}.${ext}`;
    const bytes = await fetchRemoteArtifactBytes(fetchImpl, new URL(rel, publicBase).href, { optional: true });
    if (!bytes) continue;
    const expectedSri = `sha256-${Buffer.from(digest, 'hex').toString('base64')}`;
    files[`public/${rel}`] = { key: `public/${rel}`, ...cache.putBlob(bytes, expectedSri), contentType: ctypeOf(rel) };
  }
}
