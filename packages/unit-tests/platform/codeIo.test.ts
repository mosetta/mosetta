import { afterEach, describe, expect, it, vi } from 'vitest';
import { RootCodeStore, codeIoKeyAllowed, codeProviderGeneration } from '../../host-platform/src/authorities';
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
  it('supports a long phase and refreshes the decision after signing instead of extending a stale hit', async () => {
    const f = await physicalFixture(); const sign = crypto.subtle.sign.bind(crypto.subtle); let delayed = false;
    vi.spyOn(crypto.subtle, 'sign').mockImplementation(async (...args) => {
      const answer = await sign(...args); if (!delayed) {
        delayed = true; f.advance(11000);
      } return answer;
    });
    expect((await f.store.put('project@1.0.0/new/new.component.js', 'code')).status).toBe(200); expect(f.sends()).toBe(1);
  });
  it('does not send when the actual pass expires during asynchronous signing', async () => {
    const f = await physicalFixture(); const sign = crypto.subtle.sign.bind(crypto.subtle); let delayed = false;
    vi.spyOn(crypto.subtle, 'sign').mockImplementation(async (...args) => {
      const answer = await sign(...args); if (!delayed) {
        delayed = true; f.advance(600000);
      } return answer;
    });
    await expect(f.store.put('project@1.0.0/new/new.component.js', 'code')).rejects.toMatchObject({ status: 401 }); expect(f.sends()).toBe(0);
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
    await expect(f.store.put('project@1.0.0/new/new.component.js', 'code')).rejects.toMatchObject({ status: 401 }); expect(f.sends()).toBe(0);
  });
  it('allows distinct completed artifact steps and preserves uncertainty after one physical failure', async () => {
    const f = await physicalFixture();
    expect((await f.store.put('project@1.0.0/a/a.component.js', 'a')).ok).toBe(true);
    expect((await f.store.put('project@1.0.0/b/b.component.js', 'b')).ok).toBe(true);
    expect(f.sends()).toBe(2);
    const failing = new RootCodeStore(provider, 'release.push', { executor: f.engine, operation: f.operation, handle: f.handle, providerGeneration: f.providerGeneration },
      () => Promise.reject(new Error('Lost committed write')));
    await expect(failing.put('project@1.0.0/c/c.component.js', 'c')).rejects.toMatchObject({ status: 503 });
    await expect(f.store.put('project@1.0.0/c/c.component.js', 'c')).rejects.toMatchObject({ status: 401 }); expect(f.sends()).toBe(2);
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
    expect(codeIoKeyAllowed('release.push', 'PUT', 'deps/index.json', { palette: '@acme/ui' })).toBe(true);
    expect(codeIoKeyAllowed('release.trace', 'PUT', 'releases/receipt.json')).toBe(true);
    expect(codeIoKeyAllowed('release.trace', 'PUT', 'sources/head.json')).toBe(false);
  });
});
