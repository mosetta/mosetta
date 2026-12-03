import { afterEach, describe, expect, it, vi } from 'vitest';
import code from '../../../apps/api/tiles/code/code.server';
import { writeTar } from '../../tar/src/tar.mjs';
import { PUBLISH_TARGET_HEADER } from '../../server-action/src/core/core';
import { codeIoFetch } from '../../host-platform/src/authorities';
import { codeProviderGeneration } from '../../host-platform/src/authorities';
import { reconcileCatalogue } from '../../host-platform/src/authorities/catalogueRecovery';
import { SqlProjectCataloguePublish } from '../../tenancy/src/projectIo/sqlCataloguePublish';
import { projectIoFixture, cleanupProjectIo } from './projectIoFixture';
import type { IStoreConnector } from '../../stores/src/stores';

afterEach(cleanupProjectIo);
async function setup() {
  const f = await projectIoFixture();
  const pair = ['public', 'private'].map((side) => ({ name: 'palettes/project:' + side + '-code', store: side + '-code', intent: 'read-write',
    connector: { transport: 's3', endpoint: 'https://s3.test/', bucket: 'code', prefix: side + '/', credentials: { accessKeyId: 'fixture', secretAccessKey: 'synthetic' } } } as IStoreConnector));
  const operation = { ...f.operation, target: { ...f.operation.target, providerGeneration: await codeProviderGeneration(pair) } };
  const handle = await f.engine.open(operation), catalogue = new SqlProjectCataloguePublish(f.sql, operation, f.read, f.now);
  const objects = new Map<string, string>(); const physical: { method: string; path: string; authorization: string | null }[] = [];
  const control = { interruptPrivate: false, interruptTrace: false };
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init), path = new URL(request.url).pathname;
    physical.push({ method: request.method, path, authorization: request.headers.get('authorization') });
    if (request.method === 'GET') return objects.has(path) ? new Response(objects.get(path), { headers: { etag: '"fixture"' } }) : new Response(null, { status: 404 });
    if (request.method !== 'PUT') throw new Error('Unexpected physical method');
    if (path === '/code/private/index.json' && control.interruptPrivate) return new Response(null, { status: 503 });
    if (/^\/code\/private\/releases\/[^/]+\.json$/.test(path) && control.interruptTrace) return new Response(null, { status: 503 });
    if (request.headers.get('if-none-match') === '*' && objects.has(path)) return new Response(null, { status: 412 });
    if (request.headers.has('if-match') && (!objects.has(path) || request.headers.get('if-match') !== '"fixture"')) return new Response(null, { status: 412 });
    objects.set(path, await request.text()); return new Response(null, { status: 200, headers: { etag: '"fixture"' } });
  };
  const port = { fetch: (request: Request) => codeIoFetch(request, () => Promise.resolve({ operation: 'release.push', public: pair[0], private: pair[1],
    physical: { executor: f.engine, operation, handle, catalogue, providerGeneration: operation.target.providerGeneration } }), send) };
  const config = { database: f.sql, target: () => ({ public: pair[0], private: pair[1] }) };
  return { ...f, objects, physical, port, control, config, send, operation };
}
async function push(key: string, body = 'asset'): Promise<Request> {
  const bytes = new TextEncoder().encode(body), hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((one) => one.toString(16).padStart(2, '0')).join('');
  return new Request('https://api.test/api/server-action/code/push', { method: 'POST', headers: { [PUBLISH_TARGET_HEADER]: JSON.stringify({ name: 'palettes/project' }) },
    body: writeTar([{ name: 'release.json', data: new TextEncoder().encode(JSON.stringify({ catalogs: { public: [], private: [] }, files: { public: [{ key, size: bytes.length, sha256: hash }], private: [] }, provenance: {} })) }, { name: 'public/' + key, data: bytes }]) });
}
describe('actual API code module through private CodeIo and primary SQL', () => {
  it('restores the original immutable release audit record if its write was interrupted after both indexes', async () => {
    const f = await setup();
    f.control.interruptTrace = true;
    const pushed = await code.fetch(await push('project@1.0.0/asset/asset.component.js'), { CODE_IO: f.port });
    expect(pushed.ok).toBe(false);
    const trace = f.db.prepare('SELECT trace_key FROM project_io_catalogue_traces').get()?.trace_key;
    if (typeof trace !== 'string') throw new Error('Missing audit step');
    f.control.interruptTrace = false;
    f.db.prepare('UPDATE project_io_catalogues SET deadline_ms=0').run();
    const recovered = await reconcileCatalogue(f.config, f.operation.id, { authorize: vi.fn(async () => {}), send: f.send });
    expect(await recovered.json()).toMatchObject({ state: 'completed' });
    expect(JSON.parse(f.objects.get('/code/private/' + trace)!)).toMatchObject({ target: 'palettes/project' });
  });
  it('reconciles an interrupted push against both pinned bodies and leaves a concurrent store change untouched', async () => {
    const f = await setup();
    f.control.interruptPrivate = true;
    const pushed = await code.fetch(await push('project@1.0.0/asset/asset.component.js'), { CODE_IO: f.port });
    expect(pushed.ok).toBe(false);
    expect(f.db.prepare('SELECT state FROM project_io_catalogues').get()?.state).toBe('uncertain');
    const options = { authorize: vi.fn(async () => {}), send: f.send };
    const reconcile = () => reconcileCatalogue(f.config, f.operation.id, options);
    await expect(reconcile()).rejects.toMatchObject({ status: 503 });
    f.db.prepare('UPDATE project_io_catalogues SET deadline_ms=0').run();
    f.control.interruptPrivate = false;
    f.objects.set('/code/private/index.json', 'other catalogue');
    expect(await (await reconcile()).json()).toMatchObject({ state: 'store_changed' });
    expect(f.objects.get('/code/private/index.json')).toBe('other catalogue');
    f.objects.delete('/code/private/index.json');
    const puts = () => f.physical.filter((one) => one.method === 'PUT').length;
    const before = puts();
    expect(await (await reconcile()).json()).toMatchObject({ state: 'completed' });
    expect(puts()).toBe(before + 1);
    expect(await (await reconcile()).json()).toMatchObject({ state: 'completed' });
    expect(puts()).toBe(before + 1);
    expect(f.db.prepare('SELECT state FROM project_io_operations').get()?.state).toBe('completed');
    expect(options.authorize).toHaveBeenCalled();
  });
  it('publishes artifacts/catalogues/typed trace normally and completes its one-use ledger', async () => {
    const f = await setup(), response = await code.fetch(await push('project@1.0.0/asset/asset.component.js'), { CODE_IO: f.port });
    expect(response.status).toBe(200); expect((await response.json()).ok).toBe(true);
    expect(f.physical.filter((one) => one.method === 'PUT').map((one) => decodeURIComponent(one.path))).toEqual(expect.arrayContaining(['/code/public/project@1.0.0/asset/asset.component.js', '/code/public/index.json', '/code/private/index.json']));
    expect([...f.objects.keys()].some((one) => one.startsWith('/code/private/releases/'))).toBe(true);
    expect(f.db.prepare('SELECT state FROM project_io_operations').get()!.state).toBe('completed');
    expect(f.db.prepare('SELECT state FROM project_io_catalogues').get()!.state).toBe('completed');
    expect(JSON.stringify(f.physical)).not.toContain(f.tokens.accessToken);
  });
  it.each(['sources/head.json', 'drafts/pool.json', 'releases/history.json'])('rejects a malicious manifest %s before any physical read or write', async (key) => {
    const f = await setup(), response = await code.fetch(await push(key), { CODE_IO: f.port });
    expect(response.status).toBe(409); expect(f.physical).toHaveLength(0);
    expect(f.db.prepare('SELECT state FROM project_io_operations').get()!.state).toBe('completed');
  });
  it('has no provider/key fallback when the private slot is absent', async () => {
    const response = await code.fetch(await push('asset.txt'), undefined); expect(response.status).toBe(500);
    expect((await response.json()).error.code).toBe('TARGET_NOT_GRANTED');
  });
});
