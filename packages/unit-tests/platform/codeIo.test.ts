import { afterEach, describe, expect, it, vi } from 'vitest';
import { RootCodeStore, codeIoKeyAllowed, codeProviderGeneration } from '../../host-platform/src/authorities';
import { openCodeMutation } from '../../host-platform/src/authorities/codeIoMutations';
import { declareAtomicReleaseStore } from '../../stores/src/releaseContract.mjs';
import type { IStoreConnector } from '../../stores/src/stores';
import { cleanupProjectIo, projectIoFixture } from './projectIoFixture';

afterEach(() => {
  vi.restoreAllMocks(); cleanupProjectIo();
});
const provider: IStoreConnector = { name: 'palette:public-code', store: 'public-code', intent: 'read-write',
  connector: { transport: 's3', endpoint: 'https://r2.test/', bucket: 'code', prefix: 'project/', credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic-only' } } };
async function physicalFixture() {
  const f = await projectIoFixture(), providerGeneration = await codeProviderGeneration([provider]);
  const operation = { ...f.operation, target: { ...f.operation.target, providerGeneration } };
  const handle = await f.engine.open(operation); let sends = 0;
  const store = new RootCodeStore(provider, 'release.push', { executor: f.engine, operation, handle, providerGeneration }, (_input, init) => {
    sends++; expect(init?.redirect).toBe('manual'); return Promise.resolve(new Response(null, { status: 200 }));
  });
  return { ...f, operation, handle, store, sends: () => sends, providerGeneration };
}

describe('code physical I/O after real S3 async signing', () => {
  it.each([
    ['sources.write', false, false],
    ['release.settle', true, false],
    ['draft.add', false, false],
    ['draft.add', true, true],
  ] as const)('checks the store contract before opening %s (declared: %s, enforced: %s)', async (code, declared, conditional) => {
    const f = await projectIoFixture();
    const pair = { public: provider, private: { ...provider, store: 'private-code', name: 'palette:private-code' } as const };
    const operation = { ...f.operation, target: { ...f.operation.target, providerGeneration: await codeProviderGeneration([pair.public, pair.private]) } };
    const paths: string[] = [];
    const objects = new Map<string, string>();
    const send: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const key = new URL(request.url).pathname;
      paths.push(key);
      if (request.method === 'PUT') {
        if (conditional && request.headers.has('if-match')) return new Response(null, { status: 412 });
        if (conditional && request.headers.get('if-none-match') === '*' && objects.has(key)) return new Response(null, { status: 412 });
        objects.set(key, await request.text());
      }
      const body = objects.get(key);
      const response = body === undefined ? new Response(null, { status: 404 }) : new Response(body, { headers: { etag: '"fixture"' } });
      return declared ? declareAtomicReleaseStore(response) : response;
    };
    const opening = openCodeMutation(code, pair, { operation, executor: f.engine, send });
    if (conditional) await opening;
    else await expect(opening).rejects.toMatchObject({ status: 503 });
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.every((path) => path.endsWith('/releases/bindings/contract/v1.json'))).toBe(true);
    expect(f.db.prepare('SELECT operation_id FROM project_io_operations').all()).toEqual(conditional ? [{ operation_id: operation.id }] : []);
  });

  it('supports a long phase and refreshes the decision after signing instead of extending a stale hit', async () => {
    const f = await physicalFixture(); const sign = crypto.subtle.sign.bind(crypto.subtle); let delayed = false;
    vi.spyOn(crypto.subtle, 'sign').mockImplementation(async (...args) => {
      const answer = await sign(...args); if (!delayed) {
        delayed = true; f.advance(11000);
      } return answer;
    });
    expect((await f.store.put('prefabs/project/new.json', 'code')).status).toBe(200); expect(f.sends()).toBe(1);
  });
  it('does not send when the actual pass expires during asynchronous signing', async () => {
    const f = await physicalFixture(); const sign = crypto.subtle.sign.bind(crypto.subtle); let delayed = false;
    vi.spyOn(crypto.subtle, 'sign').mockImplementation(async (...args) => {
      const answer = await sign(...args); if (!delayed) {
        delayed = true; f.advance(600000);
      } return answer;
    });
    await expect(f.store.put('prefabs/project/new.json', 'code')).rejects.toMatchObject({ status: 401 }); expect(f.sends()).toBe(0);
  });
  it('checks current family again after signing and immediately before actual fetch', async () => {
    const f = await physicalFixture(); const sign = crypto.subtle.sign.bind(crypto.subtle); let revoked = false;
    vi.spyOn(crypto.subtle, 'sign').mockImplementation(async (...args) => {
      const answer = await sign(...args);
      if (!revoked) {
        revoked = true; f.db.prepare('UPDATE identity_grants SET revoked_at = 1 WHERE session_id = ?').run(f.tokens.sessionId);
      }
      return answer;
    });
    await expect(f.store.put('prefabs/project/new.json', 'code')).rejects.toMatchObject({ status: 401 }); expect(f.sends()).toBe(0);
  });
  it('allows distinct mutable code-store steps and preserves uncertainty after one physical failure', async () => {
    const f = await physicalFixture();
    expect((await f.store.put('prefabs/project/a.json', 'a')).ok).toBe(true);
    expect((await f.store.put('prefabs/project/b.json', 'b')).ok).toBe(true);
    expect(f.sends()).toBe(2);
    const failing = new RootCodeStore(provider, 'release.push', { executor: f.engine, operation: f.operation, handle: f.handle, providerGeneration: f.providerGeneration },
      () => Promise.reject(new Error('Lost committed write')));
    await expect(failing.put('prefabs/project/c.json', 'c')).rejects.toMatchObject({ status: 503 });
    await expect(f.store.put('prefabs/project/c.json', 'c')).rejects.toMatchObject({ status: 401 }); expect(f.sends()).toBe(2);
  });
  it('refuses a changed physical provider generation before any signing or network', async () => {
    const f = await physicalFixture();
    expect(() => new RootCodeStore(provider, 'release.push', { executor: f.engine, operation: f.operation, handle: f.handle, providerGeneration: 'f'.repeat(64) })).toThrow();
    expect(f.sends()).toBe(0);
  });
  it.each(['sources/head.json', 'drafts/pool.json', 'releases/history.json', 'other@1.0.0/a/a.component.js'])('refuses malicious or cross-palette push manifest path %s before I/O', async (key) => {
    const f = await physicalFixture();
    await expect(async () => f.store.put(key, '{}')).rejects.toMatchObject({ status: 403 }); expect(f.sends()).toBe(0);
  });
  it('keeps code.edit drafts/sources distinct from published code and enforces palette write isolation', () => {
    expect(codeIoKeyAllowed('draft.add', 'PUT', 'drafts/@acme/ui/pr-1-v1/manifest.json', { palette: '@acme/ui' })).toBe(true);
    expect(codeIoKeyAllowed('draft.add', 'PUT', 'drafts/@acme/other/pr-1-v1/manifest.json', { palette: '@acme/ui' })).toBe(false);
    expect(codeIoKeyAllowed('draft.add', 'PUT', 'index.json', { palette: '@acme/ui' })).toBe(false);
    expect(codeIoKeyAllowed('draft.add', 'GET', 'index.json', { palette: '@acme/ui' })).toBe(true);
    expect(codeIoKeyAllowed('sources.write', 'PUT', 'sources/@acme/ui/head.json', { palette: '@acme/ui' })).toBe(true);
    expect(codeIoKeyAllowed('sources.write', 'PUT', 'sources/@acme/other/head.json', { palette: '@acme/ui' })).toBe(false);
    expect(codeIoKeyAllowed('sources.write', 'PUT', 'sources/blobs/abc', { palette: '@acme/ui', ifNoneMatch: '*' })).toBe(true);
    expect(codeIoKeyAllowed('sources.write', 'PUT', 'sources/blobs/abc', { palette: '@acme/ui' })).toBe(false);
    expect(codeIoKeyAllowed('release.push', 'PUT', 'deps/lodash@4.17.21/index.js', { palette: '@acme/ui', ifNoneMatch: '*' })).toBe(true);
    expect(codeIoKeyAllowed('release.push', 'PUT', 'deps/lodash@4.17.21/index.js', { palette: '@acme/ui' })).toBe(false);
    expect(codeIoKeyAllowed('release.push', 'PUT', 'deps/index.json', { palette: '@acme/ui', side: 'public', ifMatch: '"v1"' })).toBe(true);
    expect(codeIoKeyAllowed('release.push', 'PUT', 'deps/index.json', { palette: '@acme/ui', side: 'public', ifNoneMatch: '*' })).toBe(true);
    expect(codeIoKeyAllowed('release.push', 'PUT', 'deps/index.json', { palette: '@acme/ui', side: 'public' })).toBe(false);
    expect(codeIoKeyAllowed('release.push', 'PUT', 'deps/index.json', { palette: '@acme/ui', side: 'private', ifNoneMatch: '*' })).toBe(false);
    expect(codeIoKeyAllowed('release.push', 'PUT', 'index.json', { palette: '@acme/ui', side: 'public' })).toBe(false);
    expect(codeIoKeyAllowed('release.push', 'PUT', 'index.json', { palette: '@acme/ui', side: 'public', ifMatch: '"v1"', ifNoneMatch: '*' })).toBe(false);
    expect(codeIoKeyAllowed('release.push', 'PUT', 'index.json', { palette: '@acme/ui', side: 'public', ifMatch: '"v1"' })).toBe(true);
    expect(codeIoKeyAllowed('release.push', 'PUT', 'index.json', { palette: '@acme/ui', side: 'private', ifNoneMatch: '*' })).toBe(true);
    expect(codeIoKeyAllowed('release.push', 'PUT', '@acme/ui@live/evil.js', { palette: '@acme/ui', side: 'public' })).toBe(false);
    expect(codeIoKeyAllowed('release.push', 'PUT', '@acme/ui@live/evil.js', { palette: '@acme/ui', side: 'public', ifNoneMatch: '*' })).toBe(false);
    expect(codeIoKeyAllowed('release.push', 'PUT', '@acme/ui@badver/evil.js', { palette: '@acme/ui', side: 'public', ifNoneMatch: '*' })).toBe(false);
    expect(codeIoKeyAllowed('release.push', 'PUT', 'prefabs/@acme/ui/card.json', { palette: '@acme/ui', side: 'public' })).toBe(true);
    expect(codeIoKeyAllowed('release.push', 'PUT', 'prefabs/@acme/ui/card.json', { palette: '@acme/ui', side: 'private' })).toBe(false);
    expect(codeIoKeyAllowed('release.trace', 'PUT', 'releases/receipt.json')).toBe(true);
    expect(codeIoKeyAllowed('release.trace', 'PUT', 'sources/head.json')).toBe(false);
  });

  it('only admits full draft pool snapshots on the private side', () => {
    const snapshot = 'drafts/@acme/ui/pool-522a7474-4a56-4ad0-b125-031588a54b7f.json';
    const other = 'drafts/@acme/other/pool-522a7474-4a56-4ad0-b125-031588a54b7f.json';
    const options = { palette: '@acme/ui', side: 'private' } as const;
    expect(codeIoKeyAllowed('draft.list', 'GET', 'drafts/pool.json', { ...options, side: 'public' })).toBe(true);
    expect(codeIoKeyAllowed('draft.list', 'GET', snapshot, options)).toBe(true);
    expect(codeIoKeyAllowed('draft.list', 'GET', snapshot, { ...options, side: 'public' })).toBe(false);
    expect(codeIoKeyAllowed('draft.list', 'PUT', snapshot, options)).toBe(false);
    expect(codeIoKeyAllowed('draft.add', 'PUT', snapshot, { ...options, side: 'public' })).toBe(false);
    expect(codeIoKeyAllowed('draft.add', 'PUT', snapshot, { ...options, ifNoneMatch: '*' })).toBe(true);
    expect(codeIoKeyAllowed('draft.list', 'GET', 'drafts/@acme/ui/pr-1-v1/manifest.json', options)).toBe(false);
    expect(codeIoKeyAllowed('draft.add', 'PUT', 'drafts/pool.json', { ...options, ifNoneMatch: '*' })).toBe(false);
    expect(codeIoKeyAllowed('draft.add', 'PUT', 'drafts/pool.json', { ...options, side: 'public' })).toBe(false);
    expect(codeIoKeyAllowed('draft.add', 'PUT', 'drafts/pool.json', { ...options, side: 'public', ifMatch: '"current"' })).toBe(true);
    expect(codeIoKeyAllowed('draft.add', 'PUT', 'drafts/@acme/ui/revisions.json', { ...options, ifNoneMatch: '*' })).toBe(true);
    expect(codeIoKeyAllowed('draft.list', 'GET', other, options)).toBe(false);
    expect(codeIoKeyAllowed('draft.add', 'DELETE', other, options)).toBe(false);
  });
});
