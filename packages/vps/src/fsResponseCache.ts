// Layer 1 VPS disk-backed response cache behind `IResponseCache`:
// - Compact in-memory LRU metadata map answers `304 Not Modified` in <0.5 ms with zero disk I/O.
// - Response bodies live on local ephemeral disk (sharded, atomic `.part-*` + rename, bounded by
//   `maxBytes` and `maxEntries` with LRU eviction — modeled after `@mosetta/fs-media`).
import type { IResponseCache } from '@mosetta/server/types';
import { createDefaultCacheFs, parseCacheTtlSeconds, sha256Hex, weakEtagMatches } from './fsResponseCacheFs';
import type { IFsResponseCacheFs } from './fsResponseCacheFs';

export type { IFsResponseCacheFs };

export const DEFAULT_HTML_CACHE_DIR = '/var/lib/mosetta/html-cache';
export const DEFAULT_HTML_CACHE_MAX_MB = 500;
const DEFAULT_MAX_ENTRIES = 10_000;
const MAX_SINGLE_ENTRY_BYTES = 16 * 1024 * 1024;
const BYTES_PER_MIB = 1024 * 1024;

const NOT_MODIFIED_HEADERS = new Set([
  'etag',
  'cache-control',
  'x-mosetta-render-cache-control',
  'x-mosetta-matched-route',
  'x-mosetta-matched-page',
]);

export interface IFsResponseCacheOptions {
  readonly dir?: string;
  readonly maxBytes?: number;
  readonly maxEntries?: number;
  readonly maxEntryBytes?: number;
  readonly cleanOnStart?: boolean;
  readonly fs?: IFsResponseCacheFs;
  readonly now?: () => number;
}

export interface IFsResponseCacheStats {
  readonly entries: number;
  readonly bytes: number;
  readonly diskReads: number;
  readonly memoryNotModifiedHits: number;
}

interface ICachedEntryMeta {
  readonly key: string;
  readonly etag: string | null;
  readonly status: number;
  readonly statusText: string;
  readonly headers: readonly (readonly [string, string])[];
  readonly filePath: string;
  readonly size: number;
  readonly expiresAt: number;
}

function buildNotModifiedHeaders(meta: ICachedEntryMeta): Headers {
  const headers = new Headers();
  for (const [name, value] of meta.headers) {
    if (NOT_MODIFIED_HEADERS.has(name.toLowerCase())) headers.append(name, value);
  }
  return headers;
}

/**
 * Disk-backed `IResponseCache` with an in-memory LRU metadata index.
 * Answers conditional `If-None-Match` hits with `304 Not Modified` straight from memory (zero disk
 * reads), serves full `200` hits from sharded local files, and enforces byte/entry LRU bounds.
 */
export class FsResponseCache implements IResponseCache {
  private readonly dir: string;

  private readonly maxBytes: number;

  private readonly maxEntries: number;

  private readonly maxEntryBytes: number;

  private readonly cleanOnStart: boolean;

  private readonly fs: IFsResponseCacheFs;

  private readonly now: () => number;

  private readonly entries = new Map<string, ICachedEntryMeta>();

  private readonly createdShards = new Set<string>();

  private initPromise: Promise<void> | null = null;

  private totalBytes = 0;

  private diskReads = 0;

  private memoryNotModifiedHits = 0;

  constructor(options: IFsResponseCacheOptions = {}) {
    this.dir = (options.dir?.trim() || DEFAULT_HTML_CACHE_DIR).replace(/\/+$/, '');
    this.maxBytes = options.maxBytes ?? DEFAULT_HTML_CACHE_MAX_MB * BYTES_PER_MIB;
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.maxEntryBytes = Math.min(this.maxBytes, options.maxEntryBytes ?? MAX_SINGLE_ENTRY_BYTES);
    this.cleanOnStart = options.cleanOnStart ?? true;
    this.fs = options.fs ?? createDefaultCacheFs();
    this.now = options.now ?? Date.now;
  }

  stats(): IFsResponseCacheStats {
    return {
      entries: this.entries.size,
      bytes: this.totalBytes,
      diskReads: this.diskReads,
      memoryNotModifiedHits: this.memoryNotModifiedHits,
    };
  }

  async matchConditional(request: Request, ifNoneMatch: string): Promise<Response | undefined> {
    const meta = this.lookupFreshMeta(request.url);
    if (!meta) return undefined;
    if (meta.etag && weakEtagMatches(ifNoneMatch, meta.etag)) {
      this.memoryNotModifiedHits += 1;
      return new Response(null, { status: 304, headers: buildNotModifiedHeaders(meta) });
    }
    return this.readCachedBody(meta);
  }

  async match(request: Request): Promise<Response | undefined> {
    const meta = this.lookupFreshMeta(request.url);
    if (!meta) return undefined;
    return this.readCachedBody(meta);
  }

  async put(request: Request, response: Response): Promise<void> {
    const ttlSeconds = parseCacheTtlSeconds(response.headers);
    if (ttlSeconds <= 0 || this.maxBytes <= 0) {
      await response.body?.cancel();
      return;
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > this.maxEntryBytes) return;
    const key = request.url;
    const hash = await sha256Hex(key);
    const shardDir = `${this.dir}/${hash.slice(0, 2)}`;
    const filePath = `${shardDir}/${hash}.bin`;
    const tmpPath = `${this.dir}/.part-${hash.slice(0, 12)}-${crypto.randomUUID()}`;

    await this.writeAtomic(shardDir, { tmpPath, filePath, bytes });
    this.recordEntry(key, response, { filePath, size: bytes.byteLength, expiresAt: this.now() + ttlSeconds * 1000 });
    await this.evictIfNeeded();
  }

  private async writeAtomic(
    shardDir: string,
    target: { readonly tmpPath: string; readonly filePath: string; readonly bytes: Uint8Array },
  ): Promise<void> {
    await this.ensureShard(shardDir);
    try {
      await this.fs.writeFile(target.tmpPath, target.bytes);
      await this.fs.rename(target.tmpPath, target.filePath);
    } catch (error) {
      // fallback: remove incomplete staging file before propagating write failure
      await this.fs.remove(target.tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private recordEntry(
    key: string,
    response: Response,
    meta: { readonly filePath: string; readonly size: number; readonly expiresAt: number },
  ): void {
    const headers: [string, string][] = [];
    response.headers.forEach((value, name) => {
      headers.push([name, value]);
    });
    const next: ICachedEntryMeta = {
      key,
      etag: response.headers.get('etag'),
      status: response.status,
      statusText: response.statusText,
      headers,
      ...meta,
    };
    const previous = this.entries.get(key);
    if (previous) {
      this.entries.delete(key);
      this.totalBytes = Math.max(0, this.totalBytes - previous.size);
    }
    this.entries.set(key, next);
    this.totalBytes += next.size;
  }

  private lookupFreshMeta(key: string): ICachedEntryMeta | null {
    const meta = this.entries.get(key);
    if (!meta) return null;
    if (meta.expiresAt <= this.now()) {
      void this.dropEntry(key, meta);
      return null;
    }
    this.entries.delete(key);
    this.entries.set(key, meta);
    return meta;
  }

  private async readCachedBody(meta: ICachedEntryMeta): Promise<Response | undefined> {
    this.diskReads += 1;
    let bytes: Uint8Array | null;
    try {
      bytes = await this.fs.readFile(meta.filePath);
    } catch {
      // fallback: unreadable cache file behaves as a miss and is evicted from memory
      await this.dropEntry(meta.key, meta);
      return undefined;
    }
    if (bytes === null) {
      this.removeFromIndex(meta.key, meta);
      return undefined;
    }
    const headers = new Headers();
    for (const [name, value] of meta.headers) headers.append(name, value);
    return new Response(bytes.slice(), {
      status: meta.status,
      statusText: meta.statusText,
      headers,
    });
  }

  private async ensureShard(shardDir: string): Promise<void> {
    this.initPromise ??= this.initializeRoot();
    await this.initPromise;
    if (this.createdShards.has(shardDir)) return;
    await this.fs.mkdir(shardDir, { recursive: true });
    this.createdShards.add(shardDir);
  }

  private async initializeRoot(): Promise<void> {
    if (this.cleanOnStart) {
      await this.fs.remove(this.dir, { recursive: true, force: true }).catch(() => undefined);
    }
    await this.fs.mkdir(this.dir, { recursive: true });
  }

  private removeFromIndex(key: string, expected: ICachedEntryMeta): void {
    if (this.entries.get(key) !== expected) return;
    this.entries.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - expected.size);
  }

  private async dropEntry(key: string, expected: ICachedEntryMeta): Promise<void> {
    this.removeFromIndex(key, expected);
    await this.fs.remove(expected.filePath, { force: true }).catch(() => undefined);
  }

  private async evictIfNeeded(): Promise<void> {
    const removals: Promise<void>[] = [];
    while (this.entries.size > 0 && (this.totalBytes > this.maxBytes || this.entries.size > this.maxEntries)) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey)!;
      this.entries.delete(oldestKey);
      this.totalBytes = Math.max(0, this.totalBytes - oldest.size);
      removals.push(this.fs.remove(oldest.filePath, { force: true }).catch(() => undefined));
    }
    if (removals.length > 0) await Promise.all(removals);
  }
}

/** Builds the default VPS `FsResponseCache` from environment variables unless overridden by `runtime.responseCache`. */
export function createVpsResponseCache(
  env: { readonly EDGE_HTML_CACHE_DIR?: string; readonly EDGE_HTML_CACHE_MAX_MB?: string },
  runtime: { readonly responseCache?: IResponseCache | null; readonly now?: () => number },
  parseIntFn: (raw: string | undefined, fallback: number) => number,
): IResponseCache | null {
  if (runtime.responseCache !== undefined) return runtime.responseCache;
  return new FsResponseCache({
    dir: env.EDGE_HTML_CACHE_DIR?.trim() || DEFAULT_HTML_CACHE_DIR,
    maxBytes: parseIntFn(env.EDGE_HTML_CACHE_MAX_MB, DEFAULT_HTML_CACHE_MAX_MB) * BYTES_PER_MIB,
    now: runtime.now,
  });
}
