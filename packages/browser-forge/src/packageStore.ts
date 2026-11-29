import { parseTar } from '@mosetta/tar';
import { ForgeLockError } from './errors';
import { path } from './nodeApiBrowser';
import type { ILockPackageEntry } from './lockResolver';
import type { MutableMemoryFileSystem } from './mutableMemoryFileSystem';
import { packageCacheKey, toOwnedUint8Array, unpackTarballToFs, verifyIntegrity } from './tarballIntegrity';
import type { IReadyTarball } from './tarballIntegrity';

export { packageCacheKey, verifyIntegrity };

/** Subset of the Web Cache API required by PackageStore (easily mocked in unit tests). */
export interface ICacheLike {
  match(request: string | Request): Promise<Response | undefined>;
  put(request: string | Request, response: Response): Promise<void>;
  delete(request: string | Request): Promise<boolean>;
  keys(): Promise<readonly Request[]>;
}

export interface IPackageStoreOptions {
  /** Cache instance (e.g. `await caches.open('mosetta-forge-v1')`); optional in memory-only mode. */
  readonly cache?: ICacheLike | null;
  /** URL builder for fetching an individual npm tarball through the platform proxy. */
  readonly tarballUrl: (name: string, version: string) => string;
  /** Optional URL of the fixed framework mega-bundle (uncompressed tar of `<name>@<ver>.tgz` files). */
  readonly frameworkBundleUrl?: string | null;
  /** Custom fetch implementation (defaults to `globalThis.fetch`). */
  readonly fetchImpl?: typeof fetch;
  /** Maximum number of tarballs retained in Cache API before LRU eviction. */
  readonly maxEntries?: number;
  /** Maximum total bytes retained in Cache API before LRU eviction. */
  readonly maxBytes?: number;
}

export interface IHydratePackagesOptions {
  readonly concurrency?: number;
  readonly frameworkBundleUrl?: string | null;
}

export interface IHydrationReport {
  readonly total: number;
  readonly fromCache: number;
  readonly fromBundle: number;
  readonly fromNetwork: number;
  readonly unpackedFiles: number;
}

interface ILruEntry {
  readonly key: string;
  readonly size: number;
  readonly touchedAt: number;
}

const INDEX_KEY = 'https://mosetta-forge.cache/__lru_index__.json';

/**
 * Stores raw immutable npm `.tgz` tarballs in browser `Cache API` (never unpacked file-by-file),
 * verifies `integrity` before caching, hydrates a `MutableMemoryFileSystem` at exact `.pnpm` paths,
 * and enforces an LRU cap on entries and bytes.
 */
export class PackageStore {
  private readonly cache: ICacheLike | null;

  private readonly fetchImpl: typeof fetch;

  private readonly maxEntries: number;

  private readonly maxBytes: number;

  private readonly memoryFallback = new Map<string, Uint8Array>();

  private bundleLoadedUrl: string | null = null;

  constructor(private readonly options: IPackageStoreOptions) {
    this.cache = options.cache ?? null;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.maxEntries = options.maxEntries ?? 400;
    this.maxBytes = options.maxBytes ?? 150 * 1024 * 1024;
  }

  /**
   * Fetches and indexes the fixed framework mega-bundle (an uncompressed tar containing
   * `<name>@<version>.tgz` entries) into the cache. No-ops if already loaded in this session.
   */
  async warmFrameworkBundle(bundleUrl = this.options.frameworkBundleUrl): Promise<number> {
    if (!bundleUrl || this.bundleLoadedUrl === bundleUrl) return 0;
    const res = await this.fetchImpl(bundleUrl);
    if (!res.ok) return 0;
    const tarBytes = new Uint8Array(await res.arrayBuffer());
    let stored = 0;
    for (const entry of parseTar(tarBytes)) {
      if (!entry.name.endsWith('.tgz')) continue;
      const base = entry.name.slice(0, -4);
      const cut = base.lastIndexOf('@');
      if (cut <= 0) continue;
      await this.putTarball(base.slice(0, cut), base.slice(cut + 1), entry.data);
      stored++;
    }
    this.bundleLoadedUrl = bundleUrl;
    return stored;
  }

  async getTarball(name: string, version: string): Promise<Uint8Array | null> {
    const key = packageCacheKey(name, version);
    const inMem = this.memoryFallback.get(key);
    if (inMem) return inMem;
    if (!this.cache) return null;
    const matched = await this.cache.match(key);
    if (!matched) return null;
    const bytes = new Uint8Array(await matched.arrayBuffer());
    this.memoryFallback.set(key, bytes);
    return bytes;
  }

  async putTarball(name: string, version: string, bytes: Uint8Array): Promise<void> {
    const key = packageCacheKey(name, version);
    this.memoryFallback.set(key, bytes);
    if (!this.cache) return;
    await this.cache.put(key, new Response(toOwnedUint8Array(bytes), {
      headers: {
        'content-type': 'application/gzip',
        'cache-control': 'public, max-age=31536000, immutable',
      },
    }));
    await this.recordLru(key, bytes.byteLength);
  }

  /**
   * Ensures every lockfile package is present in `fs` under `<root>/<dirRel>`, downloading missing
   * tarballs from the framework mega-bundle first and then individually via `tarballUrl`.
   */
  async hydratePackages(
    ...[fs, rootDir, packages, opts]: [
      fs: MutableMemoryFileSystem,
      rootDir: string,
      packages: readonly ILockPackageEntry[],
      options?: IHydratePackagesOptions,
    ]
  ): Promise<IHydrationReport> {
    const concurrency = opts?.concurrency ?? 8;
    const frameworkBundleUrl = opts?.frameworkBundleUrl ?? this.options.frameworkBundleUrl;
    const { ready, missing, fromCache } = await this.partitionCachedPackages(fs, rootDir, packages);
    const { stillMissing, fromBundle } = await this.hydrateFromBundle(missing, ready, frameworkBundleUrl);
    const fromNetwork = await this.fetchMissingTarballs(stillMissing, ready, concurrency);

    let unpackedFiles = 0;
    for (const item of ready) {
      unpackedFiles += await unpackTarballToFs(fs, rootDir, item);
    }
    return { total: packages.length, fromCache, fromBundle, fromNetwork, unpackedFiles };
  }

  private async partitionCachedPackages(
    fs: MutableMemoryFileSystem,
    rootDir: string,
    packages: readonly ILockPackageEntry[],
  ): Promise<{ readonly ready: IReadyTarball[]; readonly missing: ILockPackageEntry[]; readonly fromCache: number }> {
    const ready: IReadyTarball[] = [];
    const missing: ILockPackageEntry[] = [];
    let fromCache = 0;
    for (const entry of packages) {
      if (fs.exists(path.join(rootDir, entry.dirRel, 'package.json'))) {
        fromCache++;
        continue;
      }
      const cached = await this.getTarball(entry.name, entry.version);
      if (cached) {
        ready.push({ entry, bytes: cached });
        fromCache++;
      } else {
        missing.push(entry);
      }
    }
    return { ready, missing, fromCache };
  }

  private async hydrateFromBundle(
    missing: readonly ILockPackageEntry[],
    ready: IReadyTarball[],
    bundleUrl: string | null | undefined,
  ): Promise<{ readonly stillMissing: ILockPackageEntry[]; readonly fromBundle: number }> {
    if (!missing.length || !bundleUrl || this.bundleLoadedUrl === bundleUrl) {
      return { stillMissing: [...missing], fromBundle: 0 };
    }
    await this.warmFrameworkBundle(bundleUrl);
    const stillMissing: ILockPackageEntry[] = [];
    let fromBundle = 0;
    for (const entry of missing) {
      const cached = await this.getTarball(entry.name, entry.version);
      if (cached) {
        await verifyIntegrity(cached, entry.integrity, `${entry.name}@${entry.version}`);
        ready.push({ entry, bytes: cached });
        fromBundle++;
      } else {
        stillMissing.push(entry);
      }
    }
    return { stillMissing, fromBundle };
  }

  private async fetchMissingTarballs(
    missing: readonly ILockPackageEntry[],
    ready: IReadyTarball[],
    concurrency: number,
  ): Promise<number> {
    let cursor = 0;
    let fetched = 0;
    const worker = async (): Promise<void> => {
      while (cursor < missing.length) {
        const entry = missing[cursor++];
        const res = await this.fetchImpl(this.options.tarballUrl(entry.name, entry.version));
        if (!res.ok) {
          throw new ForgeLockError(`package store: failed to fetch ${entry.name}@${entry.version} (HTTP ${res.status})`, {
            status: res.status,
            retryable: res.status >= 500 || res.status === 429,
            details: { name: entry.name, version: entry.version, httpStatus: res.status },
          });
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        await verifyIntegrity(bytes, entry.integrity, `${entry.name}@${entry.version}`);
        await this.putTarball(entry.name, entry.version, bytes);
        ready.push({ entry, bytes });
        fetched++;
      }
    };
    const workers = Math.min(concurrency, missing.length);
    if (workers > 0) await Promise.all(Array.from({ length: workers }, () => worker()));
    return fetched;
  }

  private async recordLru(key: string, size: number): Promise<void> {
    if (!this.cache) return;
    const filtered = (await this.readLruIndex()).filter((item) => item.key !== key);
    filtered.push({ key, size, touchedAt: Date.now() });
    let totalBytes = filtered.reduce((sum, item) => sum + item.size, 0);
    while (filtered.length > this.maxEntries || totalBytes > this.maxBytes) {
      const evicted = filtered.shift();
      if (!evicted) break;
      totalBytes -= evicted.size;
      this.memoryFallback.delete(evicted.key);
      await this.cache.delete(evicted.key);
    }
    await this.cache.put(INDEX_KEY, new Response(JSON.stringify(filtered), {
      headers: { 'content-type': 'application/json' },
    }));
  }

  private async readLruIndex(): Promise<ILruEntry[]> {
    if (!this.cache) return [];
    const res = await this.cache.match(INDEX_KEY);
    if (!res) return [];
    try {
      const parsed = await res.json() as unknown;
      return Array.isArray(parsed) ? parsed as ILruEntry[] : [];
    } catch {
      // fallback: corrupt LRU index in Cache API resets cleanly to empty
      return [];
    }
  }
}
