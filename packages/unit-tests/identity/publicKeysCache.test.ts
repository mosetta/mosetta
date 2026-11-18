import { beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { AccessKeyRepository, PublicAccessKeysCache } from '../../identity/src/identity';
import type { JWK } from 'jose';

let first: JWK;
let second: JWK;
beforeAll(async () => {
  first = { ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'first' };
  second = { ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'second' };
});

describe('public key data with request-local transports', () => {
  it('retains public keys without retaining the first request reader', async () => {
    let now = 0;
    let closed = false;
    const cache = new PublicAccessKeysCache(() => now, 100, 10);
    const original = cache.using(() => {
      if (closed) throw new Error('request transport already closed');
      return Promise.resolve(new AccessKeyRepository({ keys: [first] }).jwks());
    });
    const key = await original.resolve('first');
    closed = true;
    expect(await cache.using(() => Promise.reject(new Error('cache hit must use no transport'))).resolve('first')).toBe(key);
    now = 100;
    expect(await cache.using(() => Promise.resolve(new AccessKeyRepository({ keys: [second] }).jwks())).resolve('second')).toBeTruthy();
  });

  it('bounds unknown-kid refreshes and permits overlapping rotation after the cooldown', async () => {
    let now = 0;
    let reads = 0;
    const cache = new PublicAccessKeysCache(() => now, 1000, 10);
    const keys = cache.using(() => {
      reads += 1;
      return Promise.resolve(new AccessKeyRepository({ keys: reads === 1 ? [first] : [first, second] }).jwks());
    });
    await keys.resolve('first');
    for (let index = 0; index < 20; index += 1) await expect(keys.resolve('unknown-' + index)).rejects.toMatchObject({ status: 401 });
    expect(reads).toBe(1);
    now = 10;
    await keys.resolve('second');
    await keys.resolve('first');
    expect(reads).toBe(2);
  });

  it('never uses expired keys during outages and bounds retries without another request promise', async () => {
    let now = 0;
    let reads = 0;
    const cache = new PublicAccessKeysCache(() => now, 10, 20);
    const keys = cache.using(() => {
      reads += 1;
      return reads === 1 ? Promise.resolve(new AccessKeyRepository({ keys: [first] }).jwks()) : Promise.reject(new Error('unavailable'));
    });
    await keys.resolve('first');
    now = 10;
    await expect(keys.resolve('first')).rejects.toMatchObject({ status: 503 });
    now = 29;
    await expect(keys.resolve('first')).rejects.toMatchObject({ status: 503 });
    expect(reads).toBe(2);
    now = 30;
    await expect(keys.resolve('first')).rejects.toMatchObject({ status: 503 });
    expect(reads).toBe(3);
  });

  it('supports TTL zero and rejects private material or malformed public key sets', async () => {
    let reads = 0;
    const cache = new PublicAccessKeysCache(() => 0, 0, 10);
    const keys = cache.using(() => {
      reads += 1; return Promise.resolve(new AccessKeyRepository({ keys: [first] }).jwks());
    });
    await keys.resolve('first');
    await keys.resolve('first');
    expect(reads).toBe(2);
    for (const value of [{ keys: [first] }, { keys: [] }, { keys: [{ kid: 'first', kty: 'RSA' }] }, null])
      await expect(new PublicAccessKeysCache().using(() => Promise.resolve(value)).resolve('first')).rejects.toMatchObject({ status: 503 });
  });

  it('waits for completed cold public data without sharing a request promise, while TTL zero performs its own read', async () => {
    vi.useFakeTimers();
    try {
      for (const ttl of [0, 100]) {
        let now = 0;
        const cache = new PublicAccessKeysCache(() => now, ttl, 1000);
        const reads: string[] = [];
        let active = 0, maxActive = 0, closed = false, settled = false;
        let finish!: (value: unknown) => void;
        const pending = cache.using(() => {
          if (closed) throw new Error('The first request transport is closed');
          reads.push('first'); active++; maxActive = Math.max(maxActive, active);
          return new Promise((resolve) => {
            finish = resolve;
          }).finally(() => {
            active--;
          });
        }).resolve('first');
        const other = cache.using(() => {
          reads.push('second'); active++; maxActive = Math.max(maxActive, active); active--;
          return Promise.resolve(new AccessKeyRepository({ keys: [first] }).jwks());
        });
        const waiting = other.resolve('first').then((key) => {
          settled = true; return key;
        });
        await vi.advanceTimersByTimeAsync(25);
        expect(settled).toBe(false); expect(reads).toEqual(['first']); expect(active).toBe(1);
        now = 50;
        finish(new AccessKeyRepository({ keys: [first] }).jwks());
        await pending; closed = true;
        await vi.advanceTimersByTimeAsync(25);
        await expect(waiting).resolves.toBeTruthy();
        expect(reads).toEqual(ttl === 0 ? ['first', 'second'] : ['first']);
        expect(maxActive).toBe(1);
        if (ttl > 0) {
          now = 100;
          let freshReads = 0;
          await expect(cache.using(() => {
            freshReads++; return Promise.reject(new Error('Expired source unavailable'));
          }).resolve('first')).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
          expect(freshReads).toBe(1); // Waiting did not restart the first load's TTL at now=50.
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds an abandoned cold load wait without starting a parallel request reader', async () => {
    vi.useFakeTimers();
    try {
      const cache = new PublicAccessKeysCache(() => 0, 1000, 50);
      let finish!: (value: unknown) => void;
      const owner = cache.using(() => new Promise(resolve => {
        finish = resolve;
      })).resolve('first');
      let otherReads = 0;
      const failed = expect(cache.using(() => {
        otherReads++; return Promise.resolve(new AccessKeyRepository({ keys: [first] }).jwks());
      }).resolve('first')).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE', status: 503 });
      await vi.advanceTimersByTimeAsync(50);
      await failed; expect(otherReads).toBe(0);
      finish(new AccessKeyRepository({ keys: [first] }).jwks()); await owner;
    } finally {
      vi.useRealTimers();
    }
  });

  it('limits concurrent cold waiters to 256 without additional public-key reads', async () => {
    vi.useFakeTimers();
    try {
      const cache = new PublicAccessKeysCache(() => 0, 1000, 1000);
      let finish!: (value: unknown) => void;
      const owner = cache.using(() => new Promise(resolve => {
        finish = resolve;
      })).resolve('first');
      let otherReads = 0;
      const other = cache.using(() => {
        otherReads++; return Promise.reject(new Error('A waiter must not use another transport'));
      });
      const waiting = Promise.all(Array.from({ length: 256 }, () => other.resolve('first')));
      await expect(other.resolve('first')).rejects.toMatchObject({ status: 503 });
      expect(otherReads).toBe(0);
      finish(new AccessKeyRepository({ keys: [first] }).jwks()); await owner;
      await vi.advanceTimersByTimeAsync(25);
      expect(await waiting).toHaveLength(256); expect(otherReads).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('propagates a failed cold load and retry cooldown to waiters without their own retry', async () => {
    vi.useFakeTimers();
    try {
      const cache = new PublicAccessKeysCache(() => 0, 1000, 1000);
      let finish!: (value: unknown) => void;
      const owner = expect(cache.using(() => new Promise(resolve => {
        finish = resolve;
      })).resolve('first')).rejects.toMatchObject({ status: 503 });
      let otherReads = 0;
      const other = cache.using(() => {
        otherReads++; return Promise.resolve(new AccessKeyRepository({ keys: [first] }).jwks());
      });
      const waiting = expect(other.resolve('first')).rejects.toMatchObject({ status: 503 });
      finish({ keys: [first] }); // Private material is rejected before any cache publication.
      await owner; await vi.advanceTimersByTimeAsync(25); await waiting;
      await expect(other.resolve('first')).rejects.toMatchObject({ status: 503 });
      expect(otherReads).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves the start deadline of a slow read and validates cache settings', async () => {
    let now = 0;
    const keys = new PublicAccessKeysCache(() => now, 10).using(() => {
      now = 10;
      return Promise.resolve(new AccessKeyRepository({ keys: [first] }).jwks());
    });
    await expect(keys.resolve('first')).rejects.toMatchObject({ status: 503 });
    for (const ttl of [-1, NaN, 0.5, 86_400_001]) expect(() => new PublicAccessKeysCache(Date.now, ttl)).toThrow();
    expect(() => new PublicAccessKeysCache(Date.now, 100, 0)).toThrow();
  });
});
