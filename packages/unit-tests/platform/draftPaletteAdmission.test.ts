import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiCodeIoPort, apiEnsurePalette } from '../../host-platform/src/authorities/apiCodeIo';
import type { IApiCodeIoConfig } from '../../host-platform/src/authorities/apiCodeIo';
import type { IApiIdentity } from '../../host-platform/src/host/apiAccess';
import { writeSnapshot } from '../../host-platform/src/palettes/paletteSources';
import { serveApi } from '../../host-platform/src/platform/apiHost';
import type { IApiHost, IPublishTarget } from '../../host-platform/src/platform/apiHost';
import { IdentityError } from '../../identity/src/identity';
import type { IStoreConnector } from '../../stores/src/stores';
import { writeTar } from '../../tar/src/tar.mjs';
import { SqlProjectPaletteEnsurer } from '../../tenancy/src/projectIo/sqlEnsurePalette';
import { SqlProjectResourceCatalogues } from '../../tenancy/src/resources/sqlCatalogue';
import { cleanupProjectIo, projectIoFixture } from './projectIoFixture';

const brand = 'project';
const name = `palettes/${brand}`;
const encoder = new TextEncoder();
const report = writeTar([
  { name: 'report.json', data: encoder.encode('{"ok":true}') },
  { name: 'out/public/index.json', data: encoder.encode('{"version":1,"palettes":{}}') },
]);

const provider = (side: 'public' | 'private'): IStoreConnector => ({
  name: `${side}-code`, store: `${side}-code`, intent: 'read-write',
  connector: { transport: 's3', endpoint: 'https://storage.test/', bucket: 'code', prefix: `${side}/`, credentials: { accessKeyId: 'test', secretAccessKey: 'fixture' } },
});

function artifactStores(): typeof fetch {
  const contracts = new Map<string, string>();
  return async (input, init) => {
    const request = new Request(input, init);
    expect(new URL(request.url).pathname).toMatch(/\/releases\/bindings\/contract\/v1\.json$/u);
    if (request.method === 'GET') return contracts.has(request.url)
      ? new Response(contracts.get(request.url), { headers: { etag: '"fixture"', 'x-mosetta-release-contract': 'atomic-v1' } })
      : new Response(null, { status: 404, headers: { 'x-mosetta-release-contract': 'atomic-v1' } });
    expect(request.method).toBe('PUT');
    const body = await request.text();
    if (request.headers.has('if-match') || contracts.has(request.url)) return new Response(null, { status: 412 });
    expect(request.headers.get('if-none-match')).toBe('*');
    contracts.set(request.url, body);
    return new Response(null, { status: 200 });
  };
}

async function setup() {
  const f = await projectIoFixture(10_000, 'program', 'code.edit');
  const catalogues = new SqlProjectResourceCatalogues(f.sql);
  const proof = await f.verifier.verify(f.tokens.accessToken);
  const { current } = await f.authority.resolve();
  const identity: IApiIdentity = {
    person: () => Promise.resolve(f.person),
    caller: () => Promise.resolve({ person: f.person, proof, current }),
    bindInvocation: async (create) => create({ person: f.person, proof, credential: f.tokens.accessToken }),
    sites: vi.fn(), forward: vi.fn(),
  };
  const pair = { public: provider('public'), private: provider('private') };
  const target: IPublishTarget = { name, project: brand, palette: brand, providers: [pair.public, pair.private], requireClean: false };
  const stores = new Map<string, string | Uint8Array<ArrayBuffer>>();
  const store = {
    get: (key: string) => Promise.resolve(stores.has(key) ? new Response(stores.get(key), { headers: { etag: '"fixture"' } }) : new Response(null, { status: 404 })),
    put(key: string, value: string | Uint8Array) {
      stores.set(key, typeof value === 'string' ? value : new Uint8Array(value));
      return Promise.resolve(new Response(null, { status: 200 }));
    },
    finish: vi.fn(), abandon: vi.fn(),
  };
  expect(await writeSnapshot(store, { base: null, write: { 'package.json': '{"name":"project","version":"0.0.1"}' }, by: 'fixture' }, brand)).toMatchObject({ ok: true });
  const rootConfig = {
    database: f.sql, verifier: f.verifier, ttlMs: 10_000, providers: () => f.providers, permissions: f.permissions,
    cabinetProjectId: f.projectId, sources: { bind: vi.fn(), check: vi.fn() }, target: () => pair, storeFetch: artifactStores(),
  };
  const configForEvent = (): IApiCodeIoConfig => ({ ...rootConfig, captures: new Map() });
  const call = (route: 'sources' | 'tar', afterCapture: () => Promise<void>, build = () => new Response(report)) => {
    const config = configForEvent();
    const open = (operation: 'sources.read' | 'draft.add') => apiCodeIoPort(config, identity, target, operation, '0'.repeat(64));
    const capture = async () => {
      await open('sources.read');
      await afterCapture();
    };
    const run = vi.fn(async () => {
      await open('draft.add');
      return Response.json({ ok: true, draft: { id: 'preview-v1' } });
    });
    const host: IApiHost = {
      identity, registry: f.registry, cabinetProjectId: f.projectId, targets: new Map(),
      paletteTarget: () => Promise.resolve(target), fullIdOf: () => Promise.resolve('@mosetta/api@0.0.7/code/server'),
      captureTarget: capture,
      sourcesOf: async () => {
        await capture();
        return store;
      },
      build: () => Promise.resolve(build()), run,
      ensurePalette: (one, permission, options) => apiEnsurePalette(config, identity, one, permission, options),
    };
    const path = route === 'sources' ? `/v1/palettes/${brand}/draft` : `/v1/code/${name}/draft`;
    const request = new Request(`https://api.test${path}`, { method: 'POST', body: '{"snapshot":1}' });
    return { response: serveApi(request, host), run, config };
  };
  const attach = (one: string = brand) => new SqlProjectPaletteEnsurer(f.sql, () => f.authority.read(), f.now).ensure({
    projectId: f.projectId, brand: one, credentialKey: f.operation.credentialKey,
  });
  return { ...f, call, attach, catalogues };
}

afterEach(cleanupProjectIo);

describe('first palette attachment through the draft API', () => {
  it.each(['sources', 'tar'] as const)('opens both %s drafts against one committed attachment generation', async (route) => {
    const f = await setup();
    const prepare = vi.spyOn(f.sql, 'prepare');
    const both = Promise.withResolvers<void>();
    const winnerAttached = Promise.withResolvers<void>();
    let captured = 0;
    const arrive = () => {
      if (++captured === 2) both.resolve();
      return both.promise;
    };
    const first = f.call(route, arrive);
    const second = f.call(route, async () => {
      await arrive();
      await winnerAttached.promise;
    });
    const firstResponse = await first.response.finally(() => winnerAttached.resolve());
    const secondResponse = await second.response;
    expect([firstResponse.status, secondResponse.status]).toEqual([200, 200]);
    const generation = f.initial.catalogue.sourceGeneration + 1;
    expect(first.config.captures.get(name)?.sourceGeneration).toBe(generation);
    expect(second.config.captures.get(name)?.sourceGeneration).toBe(generation);
    expect(f.db.prepare('SELECT source_generation FROM project_io_operations ORDER BY created_at_ms').all())
      .toEqual([{ source_generation: generation }, { source_generation: generation }]);
    expect(f.db.prepare('SELECT brand FROM palette_attachments').all()).toEqual([{ brand }]);

    const lookup = prepare.mock.calls.map(([sql]) => sql).find((sql) => sql.includes('SELECT 1 FROM project_io_palette_ensures e'))!;
    const plan = f.db.prepare(`EXPLAIN QUERY PLAN ${lookup}`).all(f.projectId, brand, f.initial.catalogue.sourceKey, generation - 1);
    expect(plan.map((row) => row.detail).join('\n')).toMatch(/SEARCH e USING INDEX project_io_palette_first_attachment/u);
  });

  it.each([
    ['revoked credential', 401, 'INVALID_PASS'],
    ['rebound source', 403, 'FORBIDDEN'],
    ['different palette', 403, 'FORBIDDEN'],
    ['unwitnessed attachment', 403, 'FORBIDDEN'],
  ] as const)('keeps %s refused before recording a draft operation', async (change, status, code) => {
    const f = await setup();
    const before = f.initial.catalogue;
    const afterCapture = async () => {
      if (change === 'different palette') {
        await f.attach('project-other');
        return;
      }
      if (change === 'unwitnessed attachment') {
        await f.registry.ensureOwnPalette(f.projectId);
        return;
      }
      await f.attach();
      if (change === 'revoked credential') f.db.prepare('UPDATE identity_sessions SET revoked_at=1 WHERE id=?').run(f.tokens.sessionId);
      if (change === 'rebound source') await f.catalogues.bindSource(f.projectId, before.sourceGeneration + 1, 'f'.repeat(64));
    };
    const event = f.call('sources', afterCapture);
    const response = await event.response;
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code } });
    expect(event.run).not.toHaveBeenCalled();
    expect(event.config.captures.get(name)?.sourceGeneration).toBe(before.sourceGeneration);
    expect(f.db.prepare('SELECT operation_id FROM project_io_operations').all()).toEqual([]);
  });

  it('does not attach a palette when the builder refuses the source snapshot', async () => {
    const f = await setup();
    const event = f.call('sources', () => Promise.resolve(), () => {
      throw new IdentityError('FORBIDDEN');
    });
    expect((await event.response).status).toBe(403);
    expect(await f.registry.palette(brand)).toBeNull();
    expect(event.run).not.toHaveBeenCalled();
  });
});
