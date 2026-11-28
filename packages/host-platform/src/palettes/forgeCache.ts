export const IMMUTABLE_HEADERS = { 'cache-control': 'public, max-age=31536000, immutable' } as const;

/** Provider-neutral cache port for immutable npm tarballs and lazy framework mega-bundles (R2/S3/Edge/Memory). */
export interface IForgeArtifactCache {
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
}

/** Narrow persistent object-store handle compatible with `@mosetta/stores` S3/R2 connectors. */
export interface IForgePersistentStore {
  get(key: string): Promise<Response>;
  put(key: string, body: Uint8Array | ArrayBuffer, options?: { readonly contentType?: string }): Promise<Response>;
}

interface IEdgeCacheHandle {
  match(req: Request): Promise<Response | undefined>;
  put(req: Request, res: Response): Promise<void>;
}

const inFlight = new Map<string, Promise<Uint8Array | null>>();

export function dedupeInFlight(key: string, work: () => Promise<Uint8Array | null>): Promise<Uint8Array | null> {
  const existing = inFlight.get(key);
  if (existing) return existing;
  const promise = work().finally(() => {
    inFlight.delete(key);
  });
  inFlight.set(key, promise);
  return promise;
}

export function copyBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

export function immutableResponse(bytes: Uint8Array, contentType: string): Response {
  return new Response(copyBytes(bytes), {
    status: 200,
    headers: { 'content-type': contentType, ...IMMUTABLE_HEADERS },
  });
}

function edgeCache(): IEdgeCacheHandle | null {
  const c = (globalThis as unknown as { caches?: { default?: IEdgeCacheHandle } }).caches?.default;
  return c ?? null;
}

function edgeRequest(key: string): Request {
  return new Request(`https://mosetta-forge.internal/${encodeURIComponent(key)}`);
}

function setMemoryBounded(
  memory: Map<string, Uint8Array>,
  maxEntries: number,
  entry: { readonly key: string; readonly bytes: Uint8Array },
): void {
  if (memory.size >= maxEntries) {
    const oldest = memory.keys().next().value;
    if (oldest !== undefined) memory.delete(oldest);
  }
  memory.set(entry.key, entry.bytes);
}

/** Default bounded in-memory + Web Cache API (`caches.default` when present) cache for immutable forge artifacts. */
export function createDefaultForgeCache(maxMemoryEntries = 64): IForgeArtifactCache {
  const memory = new Map<string, Uint8Array>();

  return {
    async get(key) {
      const hit = memory.get(key);
      if (hit) return hit;
      const edge = edgeCache();
      if (!edge) return null;
      const matched = await edge.match(edgeRequest(key));
      if (!matched) return null;
      const bytes = new Uint8Array(await matched.arrayBuffer());
      setMemoryBounded(memory, maxMemoryEntries, { key, bytes });
      return bytes;
    },
    async put(key, bytes, contentType) {
      setMemoryBounded(memory, maxMemoryEntries, { key, bytes });
      const edge = edgeCache();
      if (!edge) return;
      await edge.put(edgeRequest(key), new Response(copyBytes(bytes), {
        headers: { 'content-type': contentType, ...IMMUTABLE_HEADERS },
      }));
    },
  };
}

/**
 * Three-tier provider-neutral proxy cache:
 *   L1: bounded in-memory LRU
 *   L2: Web Cache API (`caches.default`, when available)
 *   L3: persistent object store (R2 / S3 / MinIO via `@mosetta/stores`)
 */
export function createStoreForgeCache(
  store: IForgePersistentStore,
  { prefix = 'forge-cache/', maxMemoryEntries = 64 }: { readonly prefix?: string; readonly maxMemoryEntries?: number } = {},
): IForgeArtifactCache {
  const base = createDefaultForgeCache(maxMemoryEntries);
  const normPrefix = prefix.replace(/^\/+/, '');
  const storeKey = (key: string): string => `${normPrefix}${key.replace(/^\/+/, '')}`;

  return {
    async get(key) {
      const fast = await base.get(key);
      if (fast) return fast;
      try {
        const res = await store.get(storeKey(key));
        if (!res.ok) return null;
        const bytes = new Uint8Array(await res.arrayBuffer());
        const contentType = res.headers.get('content-type') ?? 'application/octet-stream';
        await base.put(key, bytes, contentType);
        return bytes;
      } catch {
        // fallback: persistent cache miss degrades to upstream fetch
        return null;
      }
    },
    async put(key, bytes, contentType) {
      await base.put(key, bytes, contentType);
      try {
        await store.put(storeKey(key), bytes, { contentType });
      } catch {
        // safe: persistent store write failure degrades to L1/L2 without breaking the request
      }
    },
  };
}
