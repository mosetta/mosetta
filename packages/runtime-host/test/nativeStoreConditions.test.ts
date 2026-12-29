import { StoreCapabilityCore, StoreError } from '@mosetta/stores';
import { RELEASE_STORE_CONTRACT_HEADER, RELEASE_STORE_CONTRACT_KEY, RELEASE_STORE_CONTRACT_VERSION } from '@mosetta/stores/release-contract';
import { describe, expect, it, vi } from 'vitest';
import { RELEASE_STORE_STALE_ETAG, verifyReleaseStores } from '../../build/src/releaseStoreContract.mjs';
import { NATIVE_STORE_ENDPOINT } from '../src/platform/nativeSchema';
import { createNativeObjectStore, createNativeStoreFetch } from '../src/platform/sqlAdapter';
import type { INativeStoreBinding } from '../src/platform/sqlAdapter';

function fixture(conditional = true) {
  const objects = new Map<string, { body: string; etag: string }>();
  const read = vi.fn((key: string, bucket?: string) => {
    const object = objects.get(`${bucket}/${key}`);
    return Promise.resolve(object ? { found: true, ...object } : { found: false });
  });
  let revision = 0;
  const put = vi.fn<INativeStoreBinding['put']>((key, value, options) => {
    const path = `${options?.bucket}/${key}`;
    const previous = objects.get(path);
    const { ifMatch, ifNoneMatch } = options ?? {};
    if ((ifMatch && ifMatch !== previous?.etag) || (previous && (ifNoneMatch === '*' || ifNoneMatch === previous.etag))) {
      return Promise.resolve({ ok: false, preconditionFailed: true, size: 0 });
    }
    const body = typeof value === 'string' ? value : new TextDecoder().decode(value);
    const etag = `"rev-${++revision}"`;
    objects.set(path, { body, etag });
    return Promise.resolve({ ok: true, etag, size: body.length });
  });
  const binding: INativeStoreBinding = {
    ...(conditional ? { supportsConditionalWrites: true } : {}),
    get: read, head: read, put, list: vi.fn(), delete: vi.fn(),
  };
  const send = createNativeStoreFetch(binding, NATIVE_STORE_ENDPOINT, { code: 'public-js', codePrivate: 'private-js' });
  const capability = (store: 'public-code' | 'private-code', bucket: string) => new StoreCapabilityCore({
    provider: {
      name: bucket, store, intent: 'read-write',
      connector: {
        transport: 's3', endpoint: NATIVE_STORE_ENDPOINT, bucket, prefix: 'projects/site/',
        credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' },
      },
    },
    mode: 'read-write',
  }, send);
  const stores = { public: capability('public-code', 'public-js'), private: capability('private-code', 'private-js') };
  return { binding, read, put, send, stores };
}

describe('native STORE conditional requests', () => {
  it('passes the actual release handshake for both configured code buckets only', async () => {
    const { stores, send, put } = fixture();
    await verifyReleaseStores(stores);
    for (const [side, bucket] of [['public', 'public-js'], ['private', 'private-js']] as const) {
      const calls = put.mock.calls.filter(([, , options]) => options?.bucket === bucket);
      expect(calls.map(([, , options]) => options)).toEqual([
        ...Array(2).fill({ bucket, contentType: 'application/json', cacheControl: 'no-cache', ifNoneMatch: '*' }),
        { bucket, contentType: 'application/json', cacheControl: 'no-cache', ifMatch: RELEASE_STORE_STALE_ETAG },
      ]);
      const marker = await stores[side].get(RELEASE_STORE_CONTRACT_KEY);
      expect(marker.headers.get(RELEASE_STORE_CONTRACT_HEADER)).toBe(RELEASE_STORE_CONTRACT_VERSION);
      expect(marker.headers.get('etag')).toMatch(/^"rev-\d+"$/);
    }
    for (const bucket of ['projects', 'cdn']) {
      const response = await send(`${NATIVE_STORE_ENDPOINT}${bucket}/projects/site/${RELEASE_STORE_CONTRACT_KEY}`);
      expect(response.headers.has(RELEASE_STORE_CONTRACT_HEADER)).toBe(false);
    }
    expect((await stores.public.get('index.json')).headers.has(RELEASE_STORE_CONTRACT_HEADER)).toBe(false);
  });

  it('compares quoted tags atomically on write and uses the returned object for conditional reads', async () => {
    const { binding, read, put, stores, send } = fixture();
    const key = 'index.json';
    const first = await stores.public.put(key, 'first', { ifNoneMatch: '*' });
    expect(first.headers.get('etag')).toBe('"rev-1"');
    const direct = createNativeObjectStore(binding, 'public-js');
    expect(await direct.put('projects/site/index.json', 'second', { onlyIf: { etagMatches: '"rev-1"' } }))
      .toMatchObject({ etag: '"rev-2"' });
    expect(put.mock.calls[1][2]?.ifMatch).toBe('"rev-1"');
    expect((await stores.public.put(key, 'stale', { ifMatch: '"rev-1"' })).status).toBe(412);
    expect(read).not.toHaveBeenCalled();
    const cached = await stores.public.conditionalGet(key, '"rev-2"');
    expect(cached.status).toBe(304);
    expect(cached.headers.get('etag')).toBe('"rev-2"');
    expect(await (await stores.public.conditionalGet(key, '"rev-1"')).text()).toBe('second');
    const url = `${NATIVE_STORE_ENDPOINT}public-js/projects/site/${key}`;
    expect((await send(url, { headers: { 'if-match': '"rev-1"' } })).status).toBe(412);
    expect((await send(url, { headers: { 'if-match': '*' } })).status).toBe(200);
    expect((await send(url, { headers: { 'if-none-match': '*' } })).status).toBe(304);
  });

  it('refuses release verification and conditional writes on a legacy binding before writing', async () => {
    const { stores, put } = fixture(false);
    await expect(verifyReleaseStores(stores)).rejects.toThrow('does not declare an atomic write contract');
    await expect(stores.public.put('index.json', 'unsafe', { ifNoneMatch: '*' })).rejects.toThrow(StoreError);
    await expect(stores.private.put('index.json', 'unsafe', { ifMatch: '"rev-1"' })).rejects.toThrow(StoreError);
    expect(put).not.toHaveBeenCalled();
    expect((await stores.public.put('index.json', 'plain')).status).toBe(200);
  });

  it('does not report a failed native write as success or a precondition conflict', async () => {
    const { stores, put } = fixture();
    put.mockResolvedValueOnce({ ok: false, size: 0 });
    await expect(stores.public.put('index.json', 'failed', { ifNoneMatch: '*' })).rejects.toThrow(StoreError);
  });
});
