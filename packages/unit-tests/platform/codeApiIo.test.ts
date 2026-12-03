import { afterEach, describe, expect, it, vi } from 'vitest';
import code from '../../../apps/api/tiles/code/code.server';
import { sriOf } from '../../build/src/release.mjs';
import { writeTar } from '../../tar/src/tar.mjs';
import { PUBLISH_TARGET_HEADER } from '../../server-action/src/core/core';
import { codeIoFetch, codeProviderGeneration, FixedCredentialStoreReadAuthority, MaterializedProjectAuthorization } from '../../host-platform/src/authorities';
import { catalogueReceiptKey } from '../../host-platform/src/authorities/catalogueReceipt';
import { reconcileCatalogue } from '../../host-platform/src/authorities/catalogueRecovery';
import { RegistryProjectAuthorization } from '../../host-platform/src/authorization/projectAuthorization';
import { handleApiOperatorRoute } from '../../host-platform/src/wiring/apiWiringRoutes';
import { CurrentIdentity, CurrentProjectAccess } from '../../identity/src/identity';
import { SqlProjectCataloguePublish } from '../../tenancy/src/projectIo/sqlCataloguePublish';
import { SqlProjectResourceCatalogues } from '../../tenancy/src/resources/sqlCatalogue';
import { SqlResourceOwnership } from '../../tenancy/src/resources/sqlOwnership';
import { SqlResourceReadGuard } from '../../tenancy/src/resources/sqlReadGuard';
import { projectIoFixture, cleanupProjectIo } from './projectIoFixture';
import { rpcOf } from './sqlBoundaryFixture';
import type { IStoreConnector } from '../../stores/src/stores';

afterEach(cleanupProjectIo);
afterEach(() => vi.unstubAllGlobals());

async function setup(target = 'palettes/project') {
  const f = await projectIoFixture();
  const pair = ['public', 'private'].map((side) => ({ name: target + ':' + side + '-code', store: side + '-code', intent: 'read-write',
    connector: { transport: 's3', endpoint: 'https://s3.test/', bucket: 'code', prefix: side + '/', credentials: { accessKeyId: 'fixture', secretAccessKey: 'synthetic' } } } as IStoreConnector));
  const operation = { ...f.operation, target: { ...f.operation.target, name: target, providerGeneration: await codeProviderGeneration(pair) } };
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
async function push(key: string, body = 'asset', target = 'palettes/project', publicCatalog: readonly unknown[] = []): Promise<Request> {
  const bytes = new TextEncoder().encode(body), hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((one) => one.toString(16).padStart(2, '0')).join('');
  return new Request('https://api.test/api/server-action/code/push', { method: 'POST', headers: { [PUBLISH_TARGET_HEADER]: JSON.stringify({ name: target }) },
    body: writeTar([{ name: 'release.json', data: new TextEncoder().encode(JSON.stringify({ catalogs: { public: publicCatalog, private: [] }, files: { public: [{ key, size: bytes.length, sha256: hash }], private: [] }, provenance: { dirty: false } })) }, { name: 'public/' + key, data: bytes }]) });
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
  it('keeps an independent project readable during an interrupted platform publication and recovers through the operator route', async () => {
    const f = await setup('platform');
    await f.registry.setProjectLimit(f.person, 2);
    const created = await f.registry.create({ subdomain: 'independent', owner: f.person, status: 'active' });
    if (!created.ok) throw new Error('Independent project fixture failed');
    const projectId = created.project.id;
    f.db.prepare('UPDATE projects SET ready=1,disabled_distributions=? WHERE id=?').run('["news"]', projectId);
    const catalogues = new SqlProjectResourceCatalogues(f.sql);
    const sourceKey = f.initial.catalogue.sourceKey;
    await catalogues.bindSource(projectId, (await catalogues.source(projectId)).sourceGeneration, sourceKey);
    const providers = () => f.providers;
    const materialized = new MaterializedProjectAuthorization(catalogues, f.registry, sourceKey, providers, f.permissions, f.now);
    await materialized.read(f.person.id, projectId, true);
    await new SqlResourceOwnership(f.sql).seed([{ projectId, resourceId: 'article', kind: 'pages', lookupKey: 'pages/article',
      incarnation: 'article-v1', scopeId: 'common', accessVersion: 1 }]);
    const token = (await f.manager.open({ personId: f.person.id, kind: 'session', label: 'Independent reader' })).accessToken;
    const current = new CurrentProjectAccess(f.sessions, f.sessions, materialized, f.now);
    const primary = new SqlResourceReadGuard(f.sql);

    f.control.interruptPrivate = true;
    const body = 'asset';
    const descriptor = { id: 'news@1.0.0/asset/component', reference: { type: 'component', namespace: 'news', name: 'asset', version: '1.0.0' },
      dependencies: [], assets: [], integrity: await sriOf(new TextEncoder().encode(body)) };
    const pushed = await code.fetch(await push('news@1.0.0/asset/asset.component.js', body, 'platform', [descriptor]), { CODE_IO: f.port });
    expect(pushed.ok).toBe(false);
    expect(f.db.prepare('SELECT state FROM project_io_catalogues').get()?.state).toBe('uncertain');
    expect(f.objects.get('/code/public/index.json')).toContain('"news"');
    expect(f.objects.has('/code/private/index.json')).toBe(false);
    const digest = f.db.prepare('SELECT digest FROM project_io_catalogue_plans').get()?.digest;
    if (typeof digest !== 'string') throw new Error('Missing publication plan');
    const receipt = f.objects.get('/code/private/' + catalogueReceiptKey(f.operation.id, digest));
    if (!receipt) throw new Error('Missing publication plan receipt');
    const plan = JSON.parse(receipt);

    f.advance(1);
    const article = await primary.lookup(projectId, 'pages', 'pages/article');
    if (!article) throw new Error('Independent article fixture failed');
    const reader = await FixedCredentialStoreReadAuthority.bind(projectId, token, f.verifier, current, primary, new CurrentIdentity(f.sessions, f.sessions, f.now));
    await expect(reader.read(article)).resolves.toBeDefined();
    await expect(materialized.read(f.person.id, f.projectId, true)).rejects.toMatchObject({ status: 503 });

    const roles = new RegistryProjectAuthorization(f.registry, providers, f.permissions, f.now);
    const operator = new CurrentProjectAccess(f.sessions, f.sessions, roles, f.now);
    const target = () => ({ cabinetProjectId: f.projectId, operatorPermission: 'code.release', open: () => rpcOf(f.db) });
    const codeIo = () => ({ ...f.config, cabinetProjectId: f.projectId, ttlMs: 10_000, verifier: f.verifier, providers, permissions: f.permissions,
      sources: { bind: vi.fn(), check: vi.fn() } });
    const reconcile = () => handleApiOperatorRoute(new Request('https://api.test/v1/operator/reconcile', {
      method: 'POST', headers: { authorization: `Bearer ${f.tokens.accessToken}` }, body: JSON.stringify({ catalogueOperationId: f.operation.id }),
    }), { target, codeIo, internalSecret: undefined, platformBinding: () => null, createIdentity: (request) => ({
      caller: async (id, options) => {
        const proof = await f.verifier.verify(request.headers.get('authorization')!.slice('Bearer '.length));
        return { proof, current: await operator.read(proof, id, options), person: f.person };
      },
      person: vi.fn(), bindInvocation: vi.fn(), sites: vi.fn(), forward: vi.fn(),
    }) });
    vi.stubGlobal('fetch', f.send);
    await expect(reconcile()).rejects.toMatchObject({ status: 503 });
    f.advance(10_000);
    f.control.interruptPrivate = false;
    const privateIndex = '/code/private/index.json';
    const newer = JSON.stringify({ version: 1, palettes: { news: { latest: '2.0.0', versions: ['2.0.0'] } } });
    f.objects.set(privateIndex, newer);
    const puts = () => f.physical.filter((request) => request.method === 'PUT').length;
    const before = puts();
    const conflict = await reconcile();
    expect(conflict?.status).toBe(409);
    expect(await conflict?.json()).toMatchObject({ state: 'store_changed' });
    expect(f.objects.get(privateIndex)).toBe(newer);
    expect(puts()).toBe(before);

    f.objects.delete(privateIndex);
    const recovered = await reconcile();
    expect(recovered?.status).toBe(200);
    expect(await recovered?.json()).toMatchObject({ state: 'completed' });
    expect((await reconcile())?.status).toBe(200);
    expect(puts()).toBe(before + 1);
    expect(f.objects.get('/code/public/index.json')).toBe(plan.public.body);
    expect(f.objects.get(privateIndex)).toBe(plan.private.body);
    expect(f.db.prepare('SELECT state FROM project_io_catalogues').get()?.state).toBe('completed');
    expect(f.db.prepare('SELECT state FROM project_io_operations').get()?.state).toBe('completed');
    await expect(materialized.read(f.person.id, f.projectId, true)).resolves.toMatchObject({ projectId: f.projectId });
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
