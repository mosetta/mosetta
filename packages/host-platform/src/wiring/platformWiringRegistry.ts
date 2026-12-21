import { CachedRegistry, ProjectLookupCoalescer, SqlRegistry } from '@mosetta/tenancy';
import type { IProjectRecord, IProjectRegistry, ISqlDatabase } from '@mosetta/tenancy';

const PUBLIC_PROJECT_TTL_MS = 5_000;
const publicProjectRecords = new WeakMap<object, Map<string, { readonly at: number; readonly value: IProjectRecord }>>();

function proxyProjectLookups(
  inner: IProjectRegistry,
  bySubdomain: (subdomain: string) => Promise<IProjectRecord | null>,
  byCustomDomain: (domain: string) => Promise<IProjectRecord | null>,
): IProjectRegistry {
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'bySubdomain') return bySubdomain;
      if (prop === 'byCustomDomain') return byCustomDomain;
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** Short-TTL public project cache + workerd-safe in-flight coalescing keyed by DB binding. */
export function publicRegistryFor(
  registryDb: ISqlDatabase,
  cacheBinding?: object | null,
  scopeKey = 'db',
): IProjectRegistry {
  const inner = new CachedRegistry(new SqlRegistry(registryDb));
  if (!cacheBinding) return inner;
  let records = publicProjectRecords.get(cacheBinding);
  if (!records) {
    records = new Map();
    publicProjectRecords.set(cacheBinding, records);
  }
  const coalescer = ProjectLookupCoalescer.forBinding(cacheBinding);
  const cachedLookup = (cacheKey: string, load: () => Promise<IProjectRecord | null>): Promise<IProjectRecord | null> => {
    const now = Date.now();
    const hit = records.get(cacheKey);
    if (hit && now - hit.at < PUBLIC_PROJECT_TTL_MS) return Promise.resolve(hit.value);
    // A read from before an invalidation must never join a new lookup or refill the shared cache.
    return coalescer.run(`pub\0${cacheKey}`, async current => {
      const freshHit = records.get(cacheKey);
      if (freshHit && Date.now() - freshHit.at < PUBLIC_PROJECT_TTL_MS) return freshHit.value;
      const loaded = await load();
      if (!current()) return loaded;
      if (loaded && loaded.status === 'active' && loaded.ready === true) {
        if (records.size >= 256) records.delete(records.keys().next().value!);
        records.set(cacheKey, { at: Date.now(), value: loaded });
      } else {
        records.delete(cacheKey);
      }
      return loaded;
    });
  };
  return proxyProjectLookups(
    inner,
    (subdomain) => cachedLookup(`${scopeKey}\0${subdomain}`, () => inner.bySubdomain(subdomain)),
    (domain) => cachedLookup(`${scopeKey}\0domain:${domain.trim().toLowerCase()}`, () => inner.byCustomDomain(domain)),
  );
}

/** Zero-TTL strong registry with workerd-safe in-flight coalescing across concurrent requests. */
export function freshCoalescedRegistryFor(
  registryDb: ISqlDatabase,
  cacheBinding?: object | null,
  scopeKey = 'db',
): IProjectRegistry {
  const inner = new CachedRegistry(new SqlRegistry(registryDb));
  if (!cacheBinding) return inner;
  const coalescer = ProjectLookupCoalescer.forBinding(cacheBinding);
  return proxyProjectLookups(
    inner,
    (subdomain) => coalescer.run(`fresh\0${scopeKey}\0${subdomain}`, () => inner.bySubdomain(subdomain)),
    (domain) => coalescer.run(`fresh\0${scopeKey}\0domain:${domain.trim().toLowerCase()}`, () => inner.byCustomDomain(domain)),
  );
}

export function invalidatePublicProjectRecord(
  cacheBinding: object | null | undefined,
  subdomain: string | undefined,
  scopeKey?: string,
): void {
  if (!cacheBinding) return;
  ProjectLookupCoalescer.forBinding(cacheBinding).clear();
  const records = publicProjectRecords.get(cacheBinding);
  if (!records) return;
  if (subdomain === undefined) {
    // When a cluster link reconnects, any record in this scope may have changed.
    for (const key of records.keys()) {
      if (scopeKey === undefined || key.startsWith(`${scopeKey}\0`)) records.delete(key);
    }
    return;
  }
  const normalized = subdomain.trim().toLowerCase();
  if (scopeKey !== undefined) {
    records.delete(`${scopeKey}\0${subdomain}`);
    records.delete(`${scopeKey}\0domain:${normalized}`);
    return;
  }
  for (const key of [...records.keys()]) {
    if (key.endsWith(`\0${subdomain}`) || key.endsWith(`\0domain:${normalized}`)) records.delete(key);
  }
}
