import { SingleDiToken } from '@mosetta/di';

/**
 * @topic Caching public data
 *
 * Inject PUBLIC_CACHE_TOKEN into a server action for disposable public JSON. Anyone
 * in the same project scope can receive the value. Never store credentials, personal
 * data, user-specific results or permission decisions. Include the data revision in
 * the key. A miss is normal after eviction, deployment or switching nodes.
 * Hosts without a cache compute the value on every call and retain nothing.
 */
export type TPublicCacheValue = null | boolean | number | string | readonly TPublicCacheValue[] | { readonly [key: string]: TPublicCacheValue };

export interface IPublicCache {
  /** Returns a copy of the cached JSON or undefined on a miss. */
  get(key: string): Promise<TPublicCacheValue | undefined>;
  /** TTL is a positive integer in seconds. Returns false when storage is unavailable. */
  set(key: string, value: TPublicCacheValue, ttlSeconds: number): Promise<boolean>;
  delete(key: string): Promise<boolean>;
  /** Use a side-effect-free computation. Concurrent misses may compute more than once. */
  getOrCompute<T extends TPublicCacheValue>(key: string, ttlSeconds: number, compute: () => Promise<T>): Promise<T>;
}

/** Public, disposable JSON shared by callers in this module's cache scope. */
export const PUBLIC_CACHE_TOKEN = new SingleDiToken<IPublicCache>('@mosetta/server-action/public-cache');

const uncached: IPublicCache = Object.freeze({
  get: () => Promise.resolve(undefined),
  set: () => Promise.resolve(false),
  delete: () => Promise.resolve(false),
  getOrCompute: async <T extends TPublicCacheValue>(_key: string, _ttl: number, compute: () => Promise<T>) => compute(),
});

export function publicCacheOf(binding: unknown): IPublicCache {
  const candidate = binding as Partial<IPublicCache> | undefined;
  return typeof candidate?.get === 'function' && typeof candidate.set === 'function'
    && typeof candidate.delete === 'function' && typeof candidate.getOrCompute === 'function'
    ? candidate as IPublicCache : uncached;
}
