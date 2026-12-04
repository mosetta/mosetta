import { describe, expect, it, vi } from 'vitest';
import { ConnectorHandle } from '../src/handle';
import {
  declareAtomicReleaseStore,
  RELEASE_STORE_CONTRACT_HEADER,
  RELEASE_STORE_CONTRACT_KEY,
  RELEASE_STORE_CONTRACT_VERSION,
} from '../src/releaseContract.mjs';

const r2Host = '0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com';

function handle(endpoint: string, fetchImpl: typeof fetch): ConnectorHandle {
  return new ConnectorHandle({
    name: 'code', store: 'public-code', intent: 'read-write',
    connector: { transport: 's3', bucket: 'code', endpoint },
  }, fetchImpl);
}

describe('S3 release contract attestation', () => {
  it.each([
    `https://${r2Host}/`,
    'https://s3.amazonaws.com/',
    'https://s3.eu-central-1.amazonaws.com/',
  ])('attests the reserved GET through %s and keeps redirects disabled on both operations', async (endpoint) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 }));
    const store = handle(endpoint, fetchImpl);
    expect((await store.get(RELEASE_STORE_CONTRACT_KEY)).headers.get(RELEASE_STORE_CONTRACT_HEADER)).toBe(RELEASE_STORE_CONTRACT_VERSION);
    expect((await store.get('index.json')).headers.has(RELEASE_STORE_CONTRACT_HEADER)).toBe(false);
    await store.put(RELEASE_STORE_CONTRACT_KEY, 'fixture', { ifNoneMatch: '*' });
    expect(fetchImpl.mock.calls.map(([, options]) => options?.redirect)).toEqual(['manual', 'manual', 'manual']);
  });

  it.each([
    `http://${r2Host}/`,
    `https://${r2Host}.example.org/`,
    'https://s3.eu-central-1.amazonaws.com:1443/',
    'https://garage.example.org/',
  ])('requires explicit adapter attestation from %s', async (endpoint) => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(() => Promise.resolve(new Response(null, { status: 404 })));
    const store = handle(endpoint, fetchImpl);
    const response = await store.get(RELEASE_STORE_CONTRACT_KEY);
    expect(response.headers.has(RELEASE_STORE_CONTRACT_HEADER)).toBe(false);
    fetchImpl.mockImplementation(() => Promise.resolve(declareAtomicReleaseStore(new Response(null, { status: 200 }))));
    expect((await store.get(RELEASE_STORE_CONTRACT_KEY)).headers.get(RELEASE_STORE_CONTRACT_HEADER)).toBe(RELEASE_STORE_CONTRACT_VERSION);
  });

  it('refuses attestation from redirects even when a wrapped fetch follows one', async () => {
    const reply = declareAtomicReleaseStore(new Response(null, { status: 404 }));
    Object.defineProperties(reply, {
      redirected: { value: true },
      url: { value: 'https://other.example.org/code/' + RELEASE_STORE_CONTRACT_KEY },
    });
    const redirected = await handle(`https://${r2Host}/`, () => Promise.resolve(reply)).get(RELEASE_STORE_CONTRACT_KEY);
    expect(redirected.headers.has(RELEASE_STORE_CONTRACT_HEADER)).toBe(false);
  });
});
