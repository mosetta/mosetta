// Downloads and SHA-256-verifies pre-built remote palettes into `~/.mosetta/cache/` with offline fallback.
import {
  parseReleaseManifest,
  parseStoreIndex,
  releaseManifestKeyOf,
  STORE_INDEX_KEY,
} from '@mosetta/core/catalog';
import type { IReleaseManifest, IStoreIndex } from '@mosetta/core/catalog';
import { ctypeOf } from '../devServerTypes';
import { DevTwinCacheStore, sha256DigestOf } from './twinCache';
import type { ICachedFileEntry, ICachedPaletteRelease } from './twinCache';
import { DevTwinError } from './twinErrors';
import {
  cachePaletteSitePagesAndAssets,
  collectPaletteDepEntities,
  downloadPaletteSideArtifacts,
  fetchRemoteArtifactBytes,
} from './twinPaletteArtifacts';
import type { IPaletteEntity } from './twinPaletteArtifacts';

export interface IRemotePaletteSpec {
  readonly palette: string;
  readonly source: string;
  readonly publicBase: string;
  readonly privateBase?: string | null;
  readonly privateHeaders?: Readonly<Record<string, string>>;
  readonly version?: string;
}

export interface ISyncPaletteResult {
  readonly release: ICachedPaletteRelease;
  readonly cacheHit: boolean;
  readonly offline: boolean;
}

interface IRemoteManifestBundle {
  readonly version: string;
  readonly entry: IStoreIndex['palettes'][string];
  readonly manifestKey: string;
  readonly pubManifest: IReleaseManifest<IPaletteEntity>;
  readonly privManifest: IReleaseManifest<IPaletteEntity> | null;
  readonly depsRaw: Uint8Array | null;
  readonly pagesRaw: Uint8Array | null;
  readonly integrity: string;
}

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const normalizeBase = (url: string): string => (url.endsWith('/') ? url : `${url}/`);

function parseJsonBytes(bytes: Uint8Array | null): unknown {
  if (!bytes) return null;
  try {
    return JSON.parse(DECODER.decode(bytes)) as unknown;
  } catch {
    // fallback: malformed remote JSON returns null for caller validation
    return null;
  }
}

function cacheTextFile(
  cache: DevTwinCacheStore,
  files: Record<string, ICachedFileEntry>,
  entry: { readonly key: string; readonly text: string },
): void {
  const stored = cache.putBlob(ENCODER.encode(entry.text));
  files[entry.key] = { key: entry.key, ...stored, contentType: ctypeOf(entry.key) };
}

function dedupeEntities(entities: readonly IPaletteEntity[]): IPaletteEntity[] {
  const seen = new Set<string>();
  return entities.filter((entity) => {
    if (seen.has(entity.id)) return false;
    seen.add(entity.id);
    return true;
  });
}

async function loadRemoteManifestBundle(
  spec: IRemotePaletteSpec,
  bases: { readonly publicBase: string; readonly privateBase: string | null },
  fetchImpl: typeof fetch,
): Promise<IRemoteManifestBundle> {
  const indexBytes = await fetchRemoteArtifactBytes(fetchImpl, new URL(STORE_INDEX_KEY, bases.publicBase).href);
  const index = parseStoreIndex(parseJsonBytes(indexBytes));
  const entry = index?.palettes[spec.palette];
  if (!index || !entry) {
    throw new DevTwinError('TWIN_SYNC_FAILED', `Palette "${spec.palette}" not found in ${bases.publicBase}${STORE_INDEX_KEY}`);
  }
  const version = spec.version && entry.versions.includes(spec.version) ? spec.version : entry.latest;
  const manifestKey = releaseManifestKeyOf(spec.palette, version);
  const [pubRaw, privRaw, depsRaw, pagesRaw] = await Promise.all([
    fetchRemoteArtifactBytes(fetchImpl, new URL(manifestKey, bases.publicBase).href),
    bases.privateBase
      ? fetchRemoteArtifactBytes(fetchImpl, new URL(manifestKey, bases.privateBase).href, { optional: true, headers: spec.privateHeaders })
      : Promise.resolve(null),
    fetchRemoteArtifactBytes(fetchImpl, new URL('deps/index.json', bases.publicBase).href, { optional: true }),
    fetchRemoteArtifactBytes(fetchImpl, new URL(`${spec.palette}@${version}/site-pages.json`, bases.publicBase).href, { optional: true }),
  ]);
  const pubManifest = parseReleaseManifest<IPaletteEntity>(parseJsonBytes(pubRaw));
  if (!pubManifest || pubManifest.pkg !== spec.palette || pubManifest.release !== version) {
    throw new DevTwinError('TWIN_SYNC_FAILED', `Invalid public manifest for ${spec.palette}@${version}`);
  }
  const privManifest = privRaw ? parseReleaseManifest<IPaletteEntity>(parseJsonBytes(privRaw)) : null;
  const seedHashes = [pubRaw, privRaw, depsRaw, pagesRaw].map((raw) => (raw ? sha256DigestOf(raw).sri : null));
  const integrity = sha256DigestOf(ENCODER.encode(JSON.stringify([bases.publicBase, spec.palette, version, seedHashes]))).sri;
  return { version, entry, manifestKey, pubManifest, privManifest, depsRaw, pagesRaw, integrity };
}

async function fetchAndCacheOnline(
  spec: IRemotePaletteSpec,
  cache: DevTwinCacheStore,
  fetchImpl: typeof fetch,
): Promise<ISyncPaletteResult> {
  const publicBase = normalizeBase(spec.publicBase);
  const privateBase = spec.privateBase ? normalizeBase(spec.privateBase) : null;
  const bundle = await loadRemoteManifestBundle(spec, { publicBase, privateBase }, fetchImpl);
  if (cache.hasCompleteRelease(spec.palette, bundle.version, bundle.integrity)) {
    return { release: cache.getRelease(spec.palette, bundle.version, bundle.integrity)!, cacheHit: true, offline: false };
  }

  const files: Record<string, ICachedFileEntry> = {};
  const deps = collectPaletteDepEntities(bundle.pubManifest.entities, parseJsonBytes(bundle.depsRaw));
  const cachedPublicEntities = await downloadPaletteSideArtifacts({
    side: 'public', baseUrl: publicBase, entities: dedupeEntities([...bundle.pubManifest.entities, ...deps]), cache, files, fetchImpl,
  });
  const cachedPrivateEntities = privateBase && bundle.privManifest
    ? await downloadPaletteSideArtifacts({
      side: 'private', baseUrl: privateBase, headers: spec.privateHeaders, entities: bundle.privManifest.entities, cache, files, fetchImpl,
    })
    : [];
  if (bundle.pagesRaw) {
    await cachePaletteSitePagesAndAssets({
      palette: spec.palette, version: bundle.version, publicBase, pagesBytes: bundle.pagesRaw, cache, files, fetchImpl,
    });
  }

  const scopedIndex: IStoreIndex = {
    version: 1,
    palettes: {
      [spec.palette]: {
        latest: bundle.version,
        versions: [bundle.version],
        ...(bundle.entry.title ? { title: bundle.entry.title } : {}),
        ...(bundle.entry.internal ? { internal: true } : {}),
        ...(bundle.entry.base ? { base: true } : {}),
      },
    },
  };
  cacheTextFile(cache, files, { key: `public/${STORE_INDEX_KEY}`, text: JSON.stringify(scopedIndex) });
  cacheTextFile(cache, files, {
    key: `public/${bundle.manifestKey}`,
    text: JSON.stringify({ version: 1, pkg: spec.palette, release: bundle.version, entities: cachedPublicEntities }),
  });
  if (cachedPrivateEntities.length > 0) {
    cacheTextFile(cache, files, { key: `private/${STORE_INDEX_KEY}`, text: JSON.stringify(scopedIndex) });
    cacheTextFile(cache, files, {
      key: `private/${bundle.manifestKey}`,
      text: JSON.stringify({ version: 1, pkg: spec.palette, release: bundle.version, entities: cachedPrivateEntities }),
    });
  }

  const release: ICachedPaletteRelease = {
    format: 1, palette: spec.palette, version: bundle.version, source: spec.source, sourceUrl: publicBase,
    integrity: bundle.integrity, cachedAt: new Date().toISOString(),
    hasPrivateCode: cachedPrivateEntities.length > 0, hasSitePages: Boolean(bundle.pagesRaw), files,
  };
  cache.putRelease(release);
  return { release, cacheHit: false, offline: false };
}

/** Syncs one pre-built remote palette release into `cache`, reusing SHA-256 hits and falling back offline. */
export async function syncRemotePaletteToCache(options: {
  readonly spec: IRemotePaletteSpec;
  readonly cache: DevTwinCacheStore;
  readonly fetchImpl?: typeof fetch;
  readonly offline?: boolean;
}): Promise<ISyncPaletteResult> {
  const { spec, cache, offline = false } = options;
  const publicBase = normalizeBase(spec.publicBase);
  if (offline) {
    const cached = cache.getLatestRelease(spec.palette, publicBase);
    if (!cached) {
      throw new DevTwinError('TWIN_OFFLINE_NO_CACHE', `Offline mode: palette ${spec.palette} is not cached in ${cache.rootDir}`);
    }
    return { release: cached, cacheHit: true, offline: true };
  }
  try {
    return await fetchAndCacheOnline(spec, cache, options.fetchImpl ?? fetch);
  } catch (caught) {
    // fallback: if integrity failed, never hide it; otherwise reuse verified offline cache if available
    if (caught instanceof DevTwinError && caught.code === 'CACHE_INTEGRITY_MISMATCH') throw caught;
    const cached = cache.getLatestRelease(spec.palette, publicBase);
    if (cached) return { release: cached, cacheHit: true, offline: true };
    throw caught;
  }
}
