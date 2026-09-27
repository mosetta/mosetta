// The cache in front of the registry: a found project lives its TTL, an unknown subdomain only a
// moment (a project created elsewhere must not stay 404 for long), a mutation through it drops all.
import { describe, expect, it } from 'vitest';
import { CachedRegistry, MemoryRegistry } from '../../tenancy/src/tenancy';
import type { IProjectRegistry } from '../../tenancy/src/tenancy';
import { steppingClock } from './registryContract';

function counting(inner: IProjectRegistry) {
  let lookups = 0;
  const wrapped = new Proxy(inner, {
    get(target, key) {
      if (key === 'bySubdomain') {
        return (subdomain: string) => {
          lookups += 1;
          return target.bySubdomain(subdomain);
        };
      }
      const value = Reflect.get(target, key) as unknown;
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { wrapped, lookups: () => lookups };
}

describe('CachedRegistry', () => {
  it('serves a found project from memory for its TTL, then asks again', async () => {
    const memory = new MemoryRegistry(steppingClock());
    await memory.setProjectLimit({ via: 'github', login: 'alice' }, 1);
    await memory.create({ subdomain: 'acme', owner: { via: 'github', login: 'alice' } });
    const { wrapped, lookups } = counting(memory);
    let t = 0;
    const cached = new CachedRegistry(wrapped, { ttlMs: 30_000, missTtlMs: 2_000, now: () => t });
    await cached.bySubdomain('acme');
    t = 29_000;
    await cached.bySubdomain('acme');
    expect(lookups(), 'within the TTL: one lookup').toBe(1);
    t = 31_000;
    await cached.bySubdomain('acme');
    expect(lookups()).toBe(2);
  });

  it('remembers an unknown subdomain only briefly', async () => {
    const { wrapped, lookups } = counting(new MemoryRegistry(steppingClock()));
    let t = 0;
    const cached = new CachedRegistry(wrapped, { ttlMs: 30_000, missTtlMs: 2_000, now: () => t });
    expect(await cached.bySubdomain('ghost')).toBeNull();
    t = 1_000;
    await cached.bySubdomain('ghost');
    expect(lookups()).toBe(1);
    t = 2_500;
    await cached.bySubdomain('ghost');
    expect(lookups(), 'a miss is asked again after a moment').toBe(2);
  });

  it('a create through the cache is visible at once', async () => {
    const memory = new MemoryRegistry(steppingClock());
    await memory.setProjectLimit({ via: 'github', login: 'alice' }, 1);
    const cached = new CachedRegistry(memory, { now: () => 0 });
    expect(await cached.bySubdomain('acme')).toBeNull();
    await cached.create({ subdomain: 'acme', owner: { via: 'github', login: 'alice' } });
    expect((await cached.bySubdomain('acme'))?.subdomain).toBe('acme');
  });
});
