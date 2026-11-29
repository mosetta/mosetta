// Pure in-RAM Fetcher mirroring `diskFetcher.ts` (and workerd's `disk` service) 1:1 with zero disk I/O.
// Supports GET/HEAD (file bytes or directory JSON listings), PUT writes, and recursive DELETE.
import type { IFetcher } from './diskFetcher';
import { decodeRelPath, hasRawTraversal, jsonListingResponse, toRequest } from './fetcherUtils';
import type { IDirEntry } from './fetcherUtils';

export type TMemoryFileValue = Uint8Array | string;

export type TMemoryFileInit
  = | ReadonlyMap<string, TMemoryFileValue>
    | Readonly<Record<string, TMemoryFileValue>>;

export interface IMemoryFetcherOptions {
  readonly writable?: boolean;
}

interface IStoreMetadata {
  readonly defaultLastModified: string;
  readonly lastModified: Map<string, string>;
}

const TEXT_ENCODER = new TextEncoder();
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
  return typeof value === 'string' ? TEXT_ENCODER.encode(value) : new Uint8Array(value);
}

/**
 * Converts a Map or plain object of file contents into a normalized `Map<string, Uint8Array>`.
 * Keys have backslashes converted to `/`, leading/trailing slashes stripped, strings encoded as UTF-8,
 * and `Uint8Array` values copied.
 */
export function toMemoryFileMap(init?: TMemoryFileInit): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  if (!init) return out;
  const entries = init instanceof Map ? init.entries() : Object.entries(init);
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
      entries.set(rest.slice(0, slash), 'directory');
    }
  }
  return [...entries.entries()]
    .map(([name, type]) => ({ name, type }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function handleMemoryRead(
  options: { readonly store: Map<string, Uint8Array>; readonly meta: IStoreMetadata; readonly rel: string; readonly fullKey: string; readonly method: string },
): Response {
  const { store, meta, rel, fullKey, method } = options;
  if (rel !== '' && store.has(fullKey)) {
    const data = store.get(fullKey)!;
    const headers = {
      'content-type': 'application/octet-stream',
      'content-length': String(data.byteLength),
      'last-modified': meta.lastModified.get(fullKey) ?? meta.defaultLastModified,
    };
    return method === 'HEAD'
      ? new Response(null, { status: 200, headers })
      : new Response(new Uint8Array(data), { status: 200, headers });
  }
  const dirPrefix = fullKey === '' ? '' : `${fullKey}/`;
  const children = listImmediateChildren(store, dirPrefix);
  if (rel === '' || children.length > 0) {
    return jsonListingResponse(children, method);
  }
  return new Response('not found', { status: 404 });
}

function handleMemoryDelete(
  options: { readonly store: Map<string, Uint8Array>; readonly meta: IStoreMetadata; readonly rel: string; readonly fullKey: string; readonly writable: boolean },
): Response {
  const { store, meta, rel, fullKey, writable } = options;
  if (!writable) return new Response('memory store is read-only', { status: 405 });
  if (rel === '') return new Response('cannot delete root directory', { status: 403 });
  const subtreePrefix = `${fullKey}/`;
  const toDelete: string[] = [];
  for (const key of store.keys()) {
    if (key === fullKey || key.startsWith(subtreePrefix)) toDelete.push(key);
  }
  if (toDelete.length === 0) return new Response('not found', { status: 404 });
  for (const key of toDelete) {
    store.delete(key);
    meta.lastModified.delete(key);
  }
  return new Response(null, { status: 204 });
}

/**
 * Creates a Fetcher viewing keys under `prefix` (or the root `''` when `prefix` is empty) inside
 * a shared in-memory `Map<string, Uint8Array>`.
 *
 * Mirrors `createDiskFetcher` behavior 1:1.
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
      const request = toRequest(input, init);
      const rel = decodeRelPath(request.url, true);
      if (rel === null) return new Response('bad memory path', { status: 400 });

      const fullKey = normalizedPrefix
        ? (rel ? `${normalizedPrefix}/${rel}` : normalizedPrefix)
        : rel;
      const method = request.method.toUpperCase();

      if (method === 'GET' || method === 'HEAD') {
        return handleMemoryRead({ store, meta, rel, fullKey, method });
      }
      if (method === 'PUT') {
        if (!writable) return new Response('memory store is read-only', { status: 405 });
        if (rel === '') return new Response('cannot overwrite root directory', { status: 400 });
        store.set(fullKey, new Uint8Array(await request.arrayBuffer()));
        meta.lastModified.set(fullKey, new Date().toUTCString());
        return new Response(null, { status: 200 });
      }
      if (method === 'DELETE') {
        return handleMemoryDelete({ store, meta, rel, fullKey, writable });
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
