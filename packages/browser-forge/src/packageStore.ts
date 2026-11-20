import { gunzip, parseTar } from '@mosetta/tar';
import { bytesToBase64, path } from './nodeApiBrowser';
import type { ILockPackageEntry } from './lockResolver';
import type { MutableMemoryFileSystem } from './mutableMemoryFileSystem';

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

export interface IHydrationReport {
  readonly total: number;
  readonly fromCache: number;
  readonly fromBundle: number;
  readonly fromNetwork: number;
  readonly unpackedFiles: number;
}

const INDEX_KEY = 'https://mosetta-forge.cache/__lru_index__.json';
const CACHE_PREFIX = 'https://mosetta-forge.cache/pkg/';

interface ILruEntry {
  readonly key: string;
  readonly size: number;
  readonly touchedAt: number;
}

const stripLeadingSegment = (name: string): string => {
  const cleaned = name.replace(/^\.\//, '');
  const idx = cleaned.indexOf('/');
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
};

/**
 * Verifies a subresource integrity string (`sha512-...` or `sha256-...`) using Web Crypto.
 * Returns `true` when `expected` is null/empty (e.g. local untagged test tarballs), or throws on mismatch.
 */
export async function verifyIntegrity(bytes: Uint8Array, expected: string | null | undefined, label: string): Promise<void> {
  if (!expected) return;
  const trimmed = expected.trim();
  const dash = trimmed.indexOf('-');
  if (dash <= 0) throw new Error(`package store: malformed integrity "${trimmed}" for ${label}`);
  const algRaw = trimmed.slice(0, dash).toLowerCase();
  const digestExpected = trimmed.slice(dash + 1);
  const webAlg = algRaw === 'sha512' ? 'SHA-512' : algRaw === 'sha256' ? 'SHA-256' : null;
  if (!webAlg) throw new Error(`package store: unsupported integrity algorithm "${algRaw}" for ${label}`);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const raw = new Uint8Array(await globalThis.crypto.subtle.digest(webAlg, copy));
  const actual = bytesToBase64(raw);
  if (actual !== digestExpected) {
    throw new Error(`package store: integrity mismatch for ${label} (expected ${algRaw}-${digestExpected.slice(0, 12)}…, got ${actual.slice(0, 12)}…)`);
  }
}

export function packageCacheKey(name: string, version: string): string {
  return `${CACHE_PREFIX}${encodeURIComponent(name)}@${encodeURIComponent(version)}.tgz`;
}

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
    const entries = parseTar(tarBytes);
    let stored = 0;
    for (const entry of entries) {
      if (!entry.name.endsWith('.tgz')) continue;
      const base = entry.name.slice(0, -4);
      const cut = base.lastIndexOf('@');
      if (cut <= 0) continue;
      const name = base.slice(0, cut);
      const version = base.slice(cut + 1);
      await this.putTarball(name, version, entry.data);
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
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    await this.cache.put(key, new Response(copy, {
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
    fs: MutableMemoryFileSystem,
    rootDir: string,
    packages: readonly ILockPackageEntry[],
    { concurrency = 8, frameworkBundleUrl = this.options.frameworkBundleUrl }: { readonly concurrency?: number; readonly frameworkBundleUrl?: string | null } = {},
  ): Promise<IHydrationReport> {
    let fromCache = 0;
    let fromBundle = 0;
    let fromNetwork = 0;
    let unpackedFiles = 0;

    // Check which packages are missing before fetching the framework bundle
    const missing: ILockPackageEntry[] = [];
    const ready: { entry: ILockPackageEntry; bytes: Uint8Array }[] = [];

    for (const entry of packages) {
      const targetDir = path.join(rootDir, entry.dirRel);
      if (fs.exists(path.join(targetDir, 'package.json'))) {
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

    // If anything is missing and a framework bundle URL is configured, warm it once
    const stillMissing: ILockPackageEntry[] = [];
    if (missing.length && frameworkBundleUrl && this.bundleLoadedUrl !== frameworkBundleUrl) {
      await this.warmFrameworkBundle(frameworkBundleUrl);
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
    } else {
      stillMissing.push(...missing);
    }

    // Fetch remaining packages individually with bounded concurrency
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < stillMissing.length) {
        const entry = stillMissing[cursor++];
        const url = this.options.tarballUrl(entry.name, entry.version);
        const res = await this.fetchImpl(url);
        if (!res.ok) {
          throw new Error(`package store: failed to fetch ${entry.name}@${entry.version} (HTTP ${res.status})`);
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        await verifyIntegrity(bytes, entry.integrity, `${entry.name}@${entry.version}`);
        await this.putTarball(entry.name, entry.version, bytes);
        ready.push({ entry, bytes });
        fromNetwork++;
      }
    };
    const workers = Math.min(concurrency, stillMissing.length);
    if (workers > 0) {
      await Promise.all(Array.from({ length: workers }, () => worker()));
    }

    // Unpack tarballs into MutableMemoryFileSystem at exact .pnpm paths (+ @types & csstype mirrors for TS)
    for (const { entry, bytes } of ready) {
      const targetDir = path.join(rootDir, entry.dirRel);
      const mirrorTypes = entry.name.startsWith('@types/') || entry.name === 'csstype';
      const typesMirrorDir = mirrorTypes ? path.join(rootDir, 'node_modules', entry.name) : null;
      const tarBytes = await gunzip(bytes);
      for (const file of parseTar(tarBytes)) {
        if (!file.name || file.name.endsWith('/')) continue;
        const rel = stripLeadingSegment(file.name);
        if (!rel || rel.startsWith('..') || rel.includes('/../')) continue;
        fs.set(path.join(targetDir, rel), file.data);
        if (typesMirrorDir && (rel.endsWith('.d.ts') || rel === 'package.json')) {
          fs.set(path.join(typesMirrorDir, rel), file.data);
        }
        unpackedFiles++;
      }
    }

    return {
      total: packages.length,
      fromCache,
      fromBundle,
      fromNetwork,
      unpackedFiles,
    };
  }

  private async recordLru(key: string, size: number): Promise<void> {
    if (!this.cache) return;
    const index = await this.readLruIndex();
    const filtered = index.filter((item) => item.key !== key);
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
      return [];
    }
  }
}
