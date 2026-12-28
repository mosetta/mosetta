import { describe, expect, it, vi } from 'vitest';
import { ServerRequestScope } from '../src/server/runtime';
import { PUBLIC_CACHE_TOKEN } from '../src/server/server';

function cacheFor(CACHE?: unknown) {
  return ServerRequestScope.create([], new Request('https://test.invalid/'), { CACHE }).di.getByToken(PUBLIC_CACHE_TOKEN);
}

describe('public cache per server action request', () => {
  it('uses the current binding without retaining it in later request scopes', async () => {
    const binding = { get: vi.fn().mockResolvedValue(['a']), set: vi.fn(), delete: vi.fn(), getOrCompute: vi.fn() };
    expect(await cacheFor(binding).get('categories')).toEqual(['a']);
    expect(await cacheFor().get('categories')).toBeUndefined();
    expect(binding.get).toHaveBeenCalledTimes(1);
  });

  it('computes on every miss without a cache, including incomplete adapters', async () => {
    const compute = vi.fn().mockResolvedValue(7);
    const cache = cacheFor({ get: () => 3 });
    expect(await cache.getOrCompute('a', 10, compute)).toBe(7);
    expect(await cache.getOrCompute('a', 10, compute)).toBe(7);
    expect(compute).toHaveBeenCalledTimes(2);
    expect(await cache.set('a', ['one'], 10)).toBe(false);
    expect(await cache.delete('a')).toBe(false);
    await expect(cache.getOrCompute('a', 10, () => Promise.reject(new Error('failed')))).rejects.toThrow('failed');
  });
});
