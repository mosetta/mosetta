// Pure in-RAM Fetcher mirroring `diskFetcher.ts` (and workerd's `disk` service) 1:1 with zero disk I/O.
// Supports GET/HEAD (file bytes or directory JSON listings), PUT writes, and recursive DELETE.
import type { IFetcher } from './diskFetcher';

export type TMemoryFileValue = Uint8Array | string;

export type TMemoryFileInit
  = | ReadonlyMap<string, TMemoryFileValue>
    | Readonly<Record<string, TMemoryFileValue>>;

export interface IMemoryFetcherOptions {
  readonly writable?: boolean;
}

interface IDirEntry {
  readonly name: string;
  readonly type: 'file' | 'directory';
}

interface IStoreMetadata {
  readonly defaultLastModified: string;
  readonly lastModified: Map<string, string>;
}

// eslint-disable-next-line no-control-regex
const UNSAFE_PATH_RE = /[\\\u0000-\u001f\u007f]/;
const textEncoder = new TextEncoder();
const storeMetadata = new WeakMap<Map<string, Uint8Array>, IStoreMetadata>();

function metadataFor(store: Map<string, Uint8Array>): IStoreMetadata {
  let meta = storeMetadata.get(store);
  if (!meta) {
    meta = {
      defaultLastModified: new Date().toUTCString(),
      lastModified: new Map<string, string>(),
    };
    storeMetadata.set(store, meta);
  }
  return meta;
}

function normalizeMemoryKey(key: string): string {
  return key
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\/+/g, '/');
}

function toBytes(value: TMemoryFileValue): Uint8Array {
  return typeof value === 'string' ? textEncoder.encode(value) : new Uint8Array(value);
}

/**
 * Converts a Map or plain object of file contents into a normalized `Map<string, Uint8Array>`.
 * Keys have backslashes converted to `/`, leading/trailing slashes stripped, strings encoded as UTF-8,
 * and `Uint8Array` values copied.
 */
export function toMemoryFileMap(init?: TMemoryFileInit): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  if (!init) return out;
  const entries = init instanceof Map
    ? init.entries()
    : Object.entries(init);
  for (const [rawKey, rawValue] of entries) {
    const key = normalizeMemoryKey(rawKey);
    if (!key) continue;
    out.set(key, toBytes(rawValue));
  }
  return out;
}

function isNormalizedByteMap(input: Map<string, Uint8Array> | TMemoryFileInit): input is Map<string, Uint8Array> {
  if (!(input instanceof Map)) return false;
  for (const [key, value] of input.entries()) {
    if (!(value instanceof Uint8Array)) return false;
    if (!key || normalizeMemoryKey(key) !== key) return false;
  }
  return true;
}

function hasRawTraversal(rawUrl: string): boolean {
  const withoutFragment = rawUrl.split('#', 1)[0];
  const withoutQuery = withoutFragment.split('?', 1)[0];
  const schemeEnd = withoutQuery.indexOf('://');
  const pathStart = schemeEnd >= 0
    ? withoutQuery.indexOf('/', schemeEnd + 3)
    : withoutQuery.indexOf('/');
  if (pathStart < 0) return false;
  const rawPath = withoutQuery.slice(pathStart);
  if (UNSAFE_PATH_RE.test(rawPath)) return true;
  if (rawPath.split('/').some((segment) => segment === '.' || segment === '..')) return true;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return true;
  }
  if (UNSAFE_PATH_RE.test(decoded)) return true;
  return decoded.split('/').some((segment) => segment === '.' || segment === '..');
}

function decodeRelPath(rawUrl: string): string | null {
  if (hasRawTraversal(rawUrl)) return null;
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(rawUrl).pathname);
  } catch {
    return null;
  }
  if (UNSAFE_PATH_RE.test(pathname)) return null;
  const segments = pathname.split('/');
  for (const segment of segments) {
    if (segment === '.' || segment === '..') return null;
  }
  return pathname.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\/+/g, '/');
}

function listImmediateChildren(store: Map<string, Uint8Array>, dirPrefix: string): IDirEntry[] {
  const entries = new Map<string, 'file' | 'directory'>();
  for (const key of store.keys()) {
    if (dirPrefix && !key.startsWith(dirPrefix)) continue;
    const rest = dirPrefix ? key.slice(dirPrefix.length) : key;
    if (!rest) continue;
    const slash = rest.indexOf('/');
    if (slash === -1) {
      if (!entries.has(rest)) entries.set(rest, 'file');
    } else {
      const dirName = rest.slice(0, slash);
      entries.set(dirName, 'directory');
    }
  }
  const out: IDirEntry[] = [];
  for (const [name, type] of entries.entries()) {
    out.push({ name, type });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Creates a Fetcher viewing keys under `prefix` (or the root `''` when `prefix` is empty) inside
 * a shared in-memory `Map<string, Uint8Array>`.
 *
 * Mirrors `createDiskFetcher` behavior 1:1:
 * - `GET` / `HEAD` on a file returns `200` with `application/octet-stream`, `content-length`, and `last-modified`.
 * - `GET` / `HEAD` on a directory (including empty root `''`) returns `200` with sorted `application/json` `[{ name, type }]`.
 * - `PUT` (when `writable: true`) writes bytes into the backing store at the prefixed key (`200`).
 * - `DELETE` (when `writable: true`) removes an exact file or directory subtree (`204`, or `404` if missing).
 */
export function createPrefixedMemoryFetcher(
  store: Map<string, Uint8Array>,
  prefix: string,
  options: IMemoryFetcherOptions = {},
): IFetcher {
  const writable = options.writable ?? false;
  const normalizedPrefix = normalizeMemoryKey(prefix);
  const meta = metadataFor(store);

  return {
    async fetch(input: string | Request, init?: RequestInit): Promise<Response> {
      if (typeof input === 'string' && hasRawTraversal(input)) {
        return new Response('bad memory path', { status: 400 });
      }
      const request = input instanceof Request
        ? (init ? new Request(input, init) : input)
        : new Request(input, init);
      const rel = decodeRelPath(request.url);
      if (rel === null) {
        return new Response('bad memory path', { status: 400 });
      }

      const fullKey = normalizedPrefix
        ? (rel ? `${normalizedPrefix}/${rel}` : normalizedPrefix)
        : rel;
      const method = request.method.toUpperCase();

      if (method === 'GET' || method === 'HEAD') {
        if (rel !== '' && store.has(fullKey)) {
          const data = store.get(fullKey)!;
          const headers = {
            'content-type': 'application/octet-stream',
            'content-length': String(data.byteLength),
            'last-modified': meta.lastModified.get(fullKey) ?? meta.defaultLastModified,
          };
          if (method === 'HEAD') {
            return new Response(null, { status: 200, headers });
          }
          return new Response(new Uint8Array(data), { status: 200, headers });
        }

        const dirPrefix = fullKey === '' ? '' : `${fullKey}/`;
        const children = listImmediateChildren(store, dirPrefix);
        if (rel === '' || children.length > 0) {
          const listing = JSON.stringify(children);
          const bytes = textEncoder.encode(listing).byteLength;
          return new Response(method === 'HEAD' ? null : listing, {
            status: 200,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'content-length': String(bytes),
            },
          });
        }

        return new Response('not found', { status: 404 });
      }

      if (method === 'PUT') {
        if (!writable) return new Response('memory store is read-only', { status: 405 });
        if (rel === '') return new Response('cannot overwrite root directory', { status: 400 });
        const body = new Uint8Array(await request.arrayBuffer());
        store.set(fullKey, body);
        meta.lastModified.set(fullKey, new Date().toUTCString());
        return new Response(null, { status: 200 });
      }

      if (method === 'DELETE') {
        if (!writable) return new Response('memory store is read-only', { status: 405 });
        if (rel === '') return new Response('cannot delete root directory', { status: 403 });
        const subtreePrefix = `${fullKey}/`;
        const toDelete: string[] = [];
        for (const key of store.keys()) {
          if (key === fullKey || key.startsWith(subtreePrefix)) {
            toDelete.push(key);
          }
        }
        if (toDelete.length === 0) {
          return new Response('not found', { status: 404 });
        }
        for (const key of toDelete) {
          store.delete(key);
          meta.lastModified.delete(key);
        }
        return new Response(null, { status: 204 });
      }

      return new Response('method not allowed', { status: 405 });
    },
  };
}

/**
 * Creates a root in-memory Fetcher backed by a `Map<string, Uint8Array>` (used directly when
 * already normalized) or initialized from `TMemoryFileInit`.
 */
export function createMemoryFetcher(
  store: Map<string, Uint8Array> | TMemoryFileInit,
  options: IMemoryFetcherOptions = {},
): IFetcher {
  const backing = isNormalizedByteMap(store) ? store : toMemoryFileMap(store);
  return createPrefixedMemoryFetcher(backing, '', options);
}
