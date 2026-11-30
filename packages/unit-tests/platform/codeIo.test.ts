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
    expect((await f.store.put('modules/new/new.js', 'code')).status).toBe(200); expect(f.sends()).toBe(1);
  });
  it('does not send when the actual pass expires during asynchronous signing', async () => {
    const f = await physicalFixture(); const sign = crypto.subtle.sign.bind(crypto.subtle); let delayed = false;
    vi.spyOn(crypto.subtle, 'sign').mockImplementation(async (...args) => {
      const answer = await sign(...args); if (!delayed) {
        delayed = true; f.advance(600000);
      } return answer;
    });
    await expect(f.store.put('modules/new/new.js', 'code')).rejects.toMatchObject({ status: 401 }); expect(f.sends()).toBe(0);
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
    await expect(f.store.put('modules/new/new.js', 'code')).rejects.toMatchObject({ status: 401 }); expect(f.sends()).toBe(0);
  });
  it('allows distinct completed artifact steps and preserves uncertainty after one physical failure', async () => {
    const f = await physicalFixture();
    expect((await f.store.put('modules/a/a.js', 'a')).ok).toBe(true);
    expect((await f.store.put('modules/b/b.js', 'b')).ok).toBe(true);
    expect(f.sends()).toBe(2);
    const failing = new RootCodeStore(provider, 'release.push', { executor: f.engine, operation: f.operation, handle: f.handle, providerGeneration: f.providerGeneration },
      () => Promise.reject(new Error('Lost committed write')));
    await expect(failing.put('modules/c/c.js', 'c')).rejects.toMatchObject({ status: 503 });
    await expect(f.store.put('modules/c/c.js', 'c')).rejects.toMatchObject({ status: 401 }); expect(f.sends()).toBe(2);
  });
  it('refuses a changed physical provider generation before any signing or network', async () => {
    const f = await physicalFixture();
    expect(() => new RootCodeStore(provider, 'release.push', { executor: f.engine, operation: f.operation, handle: f.handle, providerGeneration: 'f'.repeat(64) })).toThrow();
    expect(f.sends()).toBe(0);
  });
  it.each(['sources/head.json', 'drafts/pool.json', 'releases/history.json'])('refuses malicious push manifest path %s before I/O', async (key) => {
    const f = await physicalFixture();
    await expect(async () => f.store.put(key, '{}')).rejects.toMatchObject({ status: 403 }); expect(f.sends()).toBe(0);
  });
  it('keeps code.edit drafts/sources distinct from published code and a release trace', () => {
    expect(codeIoKeyAllowed('draft.add', 'PUT', 'drafts/1/modules/a/a.js')).toBe(true);
    expect(codeIoKeyAllowed('draft.add', 'PUT', 'modules.json')).toBe(false);
    expect(codeIoKeyAllowed('sources.write', 'PUT', 'sources/head.json')).toBe(true);
    expect(codeIoKeyAllowed('sources.write', 'PUT', 'modules.json')).toBe(false);
    expect(codeIoKeyAllowed('release.trace', 'PUT', 'releases/receipt.json')).toBe(true);
    expect(codeIoKeyAllowed('release.trace', 'PUT', 'sources/head.json')).toBe(false);
  });
});
