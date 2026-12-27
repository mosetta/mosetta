import { afterEach, describe, expect, it, vi } from 'vitest';
import code from '../../../apps/api/tiles/code/code.server';
import { sriOf } from '../../build/src/release.mjs';
import { parseTar, writeTar } from '../../tar/src/tar.mjs';
import { PUBLISH_TARGET_HEADER } from '../../server-action/src/core/core';
import { CodeIoSession } from '../../server-action/src/server/codeIo';
import { codeIoFetch, codeProviderGeneration, FixedCredentialStoreReadAuthority, MaterializedProjectAuthorization } from '../../host-platform/src/authorities';
import { catalogueReceiptKey } from '../../host-platform/src/authorities/catalogueReceipt';
import { paletteRetryStore } from './paletteRetryFixture';
import { retryPaletteCatalogue } from '../../host-platform/src/authorities/paletteRetry';
import { reconcileCatalogue } from '../../host-platform/src/authorities/catalogueRecovery';
import { RegistryProjectAuthorization } from '../../host-platform/src/authorization/projectAuthorization';
import { readStoreCatalog } from '../../host-platform/src/palettes/storeCatalogReader';
import { handleApiOperatorRoute } from '../../host-platform/src/wiring/apiWiringRoutes';
import { CurrentIdentity, CurrentProjectAccess, IdentityError } from '../../identity/src/identity';
import { SqlProjectCataloguePublish } from '../../tenancy/src/projectIo/sqlCataloguePublish';
import { SqlProjectIo } from '../../tenancy/src/projectIo/sqlProjectIo';
import { SqlProjectResourceCatalogues } from '../../tenancy/src/resources/sqlCatalogue';
import { SqlResourceOwnership } from '../../tenancy/src/resources/sqlOwnership';
import { SqlResourceReadGuard } from '../../tenancy/src/resources/sqlReadGuard';
import { projectIoFixture, cleanupProjectIo } from './projectIoFixture';
import { rpcOf } from './sqlBoundaryFixture';
import type { IStoreConnector } from '../../stores/src/stores';

afterEach(cleanupProjectIo);

async function setup(target = 'palettes/project', withSourcePin = false, retry?: { send(request: Request): Promise<Response>; payloadDigest: string }) {
  const f = await projectIoFixture();
  let sourcePolicy: typeof f.operation.sourcePolicy;
  if (withSourcePin) {
    const deploymentId = 'legacy-code-release', pinId = 'f'.repeat(64);
    f.db.prepare('INSERT INTO root_source_deployments VALUES(?,1,1)').run(deploymentId);
    f.db.prepare('INSERT INTO root_source_pins VALUES(?,?,?,?,?,?,?,?,1)')
      .run(deploymentId, 'platform', pinId, 'code', 'modules/code/server.js', null, 'sha256-' + 'a'.repeat(43) + '=', 'https://code.test/server.js');
    const revision = Number(f.db.prepare('SELECT revision FROM root_source_deployments WHERE deployment_id=?').get(deploymentId)?.revision);
    sourcePolicy = { slot: 'platform', deploymentId, revision, pinId };
    f.source(sourcePolicy);
  }
  const pair = ['public', 'private'].map((side) => ({ name: target + ':' + side + '-code', store: side + '-code', intent: 'read-write',
    connector: { transport: 's3', endpoint: 'https://s3.test/', bucket: 'code', prefix: side + '/', credentials: { accessKeyId: 'fixture', secretAccessKey: 'synthetic' } } } as IStoreConnector));
  const operation = { ...f.operation, payloadDigest: retry?.payloadDigest ?? f.operation.payloadDigest, sourcePolicy, target: { ...f.operation.target, name: target, providerGeneration: await codeProviderGeneration(pair) } };
  const handle = await f.engine.open(operation), catalogue = new SqlProjectCataloguePublish(f.sql, operation, f.read, f.now);
  const objects = new Map<string, string>(); const physical: { method: string; path: string; authorization: string | null }[] = [];
  const control = {
    interruptPrivate: false,
    interruptTrace: false,
    weakArtifacts: false,
    weakIndexEtag: false,
    afterArtifact: undefined as ((path: string) => Promise<void>) | undefined,
  };
  async function send(this: unknown, input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
    // Native Worker fetch rejects calls with a store instance as its receiver.
    if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
    const request = new Request(input, init), path = new URL(request.url).pathname;
    physical.push({ method: request.method, path, authorization: request.headers.get('authorization') });
    if (retry) return retry.send(request);
    if (request.method === 'GET') {
      const headers = new Headers();
      if (path.endsWith('/releases/bindings/contract/v1.json')) headers.set('x-mosetta-release-contract', 'atomic-v1');
      if (!objects.has(path)) return new Response(null, { status: 404, headers });
      headers.set('etag', control.weakIndexEtag && path.endsWith('/index.json') ? 'W/"fixture"' : '"fixture"');
      return new Response(objects.get(path), { headers });
    }
    if (request.method !== 'PUT') throw new Error('Unexpected physical method');
    if (path === '/code/private/index.json' && control.interruptPrivate) return new Response(null, { status: 503 });
    if (/^\/code\/private\/releases\/[^/]+\.json$/.test(path) && control.interruptTrace) return new Response(null, { status: 503 });
    const artifact = decodeURIComponent(path).includes('project@');
    if (!(control.weakArtifacts && artifact && !path.includes('/releases/bindings/'))) {
      if (request.headers.get('if-none-match') === '*' && objects.has(path)) return new Response(null, { status: 412 });
      if (request.headers.has('if-match') && (!objects.has(path) || request.headers.get('if-match') !== '"fixture"')) return new Response(null, { status: 412 });
    }
    objects.set(path, await request.text());
    if (artifact && !path.includes('/releases/bindings/')) await control.afterArtifact?.(decodeURIComponent(path));
    return new Response(null, { status: 200, headers: { etag: '"fixture"' } });
  }
  const codePort = (opened: { operation: typeof operation; handle: object; catalogue: SqlProjectCataloguePublish; executor: SqlProjectIo }, releaseStores = { public: pair[0], private: pair[1] }) => ({
    fetch: (request: Request) => codeIoFetch(request, () => Promise.resolve({ operation: 'release.push', ...releaseStores,
      physical: { ...opened, providerGeneration: opened.operation.target.providerGeneration, releaseStores } }), send),
  });
  const port = codePort({ operation, handle, catalogue, executor: f.engine });
  const anotherPort = async (secondPrivate = pair[1]) => {
    const releaseStores = { public: pair[0], private: secondPrivate };
    const providerGeneration = await codeProviderGeneration(Object.values(releaseStores));
    const read = () => f.authority.read();
    const { catalogue: current } = await read();
    const next = {
      ...operation, id: crypto.randomUUID(), nonce: crypto.randomUUID(),
      target: { ...operation.target, providerGeneration, sourceGeneration: current.sourceGeneration },
    };
    const executor = new SqlProjectIo(f.sql, read, f.now);
    const catalogue = new SqlProjectCataloguePublish(f.sql, next, read, f.now);
    return codePort({ operation: next, handle: await executor.open(next), catalogue, executor }, releaseStores);
  };
  const config = { database: f.sql, target: () => ({ public: pair[0], private: pair[1] }), storeFetch: send };
  return { ...f, objects, physical, port, control, config, send, operation, anotherPort, privateStore: pair[1] };
}

type TCodeIoFixture = Awaited<ReturnType<typeof setup>>;

function operatorReconcile(f: TCodeIoFixture, token = f.tokens.accessToken) {
  const providers = () => f.providers;
  const roles = new RegistryProjectAuthorization(f.registry, providers, f.permissions, f.now);
  const operator = new CurrentProjectAccess(f.sessions, f.sessions, roles, f.now);
  const target = () => ({ cabinetProjectId: f.projectId, operatorPermission: 'code.release', open: () => rpcOf(f.db) });
  const codeIo = () => ({ ...f.config, cabinetProjectId: f.projectId, ttlMs: 10_000, verifier: f.verifier, providers, permissions: f.permissions,
    sources: { bind: vi.fn(), check: vi.fn() } });
  return handleApiOperatorRoute(new Request('https://api.test/v1/operator/reconcile', {
    method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ catalogueOperationId: f.operation.id }),
  }), { target, codeIo, internalSecret: undefined, platformBinding: () => null, createIdentity: (request) => ({
    caller: async (id, options) => {
      const proof = await f.verifier.verify(request.headers.get('authorization')!.slice('Bearer '.length));
      return { proof, current: await operator.read(proof, id, options), person: f.person };
    },
    person: vi.fn(), bindInvocation: vi.fn(), sites: vi.fn(), forward: vi.fn(),
  }) });
}

async function hashOf(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((one) => one.toString(16).padStart(2, '0')).join('');
}

async function legacyPublication(withSourcePin = false) {
  const f = await setup('platform', withSourcePin);
  const session = new CodeIoSession(f.port);
  const index = (name: string) => JSON.stringify({ version: 1, palettes: { [name]: { latest: '1.0.0', versions: ['1.0.0'] } } });
  const publicIndex = index('public-palette'), privateIndex = index('private-palette');

  // Old publishers wrote the pair directly and could disconnect before acknowledging settlement.
  f.objects.set('/code/public/public-palette%401.0.0/asset/asset.component.js', 'asset');
  f.db.prepare(`INSERT INTO project_io_steps(operation_id,step_id,nonce,request_digest,state,started_at_ms,result_status)
    VALUES(?,?,?,?, 'confirmed', ?,200)`).run(f.operation.id, 'legacy-artifact', 'legacy-artifact', await hashOf('asset'), f.now());
  expect((await session.public.put('index.json', publicIndex, { ifNoneMatch: '*' })).status).toBe(200);
  expect((await session.private.put('index.json', privateIndex, { ifNoneMatch: '*' })).status).toBe(200);
  expect(f.db.prepare('SELECT * FROM project_io_catalogue_plans').all()).toEqual([]);
  expect(f.db.prepare('SELECT state, result_status FROM project_io_steps').all()).toEqual(
    Array.from({ length: 3 }, () => ({ state: 'confirmed', result_status: 200 })),
  );
  expect(f.db.prepare('SELECT side, body_hash FROM project_io_catalogue_index_steps ORDER BY side').all()).toEqual([
    { side: 'private', body_hash: await hashOf(privateIndex) },
    { side: 'public', body_hash: await hashOf(publicIndex) },
  ]);
  return f;
}

function expireLegacyLease(f: TCodeIoFixture): void {
  const deadline = f.db.prepare('SELECT deadline_ms FROM project_io_catalogues').get()?.deadline_ms;
  if (typeof deadline !== 'number') throw new Error('Missing publication lease deadline');
  f.advance(deadline - f.now() + 1);
}

async function push(key: string, body = 'asset', target = 'palettes/project', publicCatalog: readonly unknown[] = []): Promise<Request> {
  const bytes = new TextEncoder().encode(body), hash = await hashOf(body);
  return new Request('https://api.test/api/server-action/code/push', { method: 'POST', headers: { [PUBLISH_TARGET_HEADER]: JSON.stringify({ name: target }) },
    body: writeTar([{ name: 'release.json', data: new TextEncoder().encode(JSON.stringify({ catalogs: { public: publicCatalog, private: [] }, files: { public: [{ key, size: bytes.length, sha256: hash }], private: [] }, provenance: { dirty: false } })) }, { name: 'public/' + key, data: bytes }]) });
}

const releaseFiles = {
  component: 'project@1.0.0/asset/asset.component.js',
  asset: 'project@1.0.0/asset/logo.svg',
  styles: 'project@1.0.0/asset/asset.styles.css',
  server: 'project@1.0.0/data/data.server.mjs',
  sourceMap: 'project@1.0.0/data/data.server.mjs.map',
  manifest: 'project@1.0.0/manifest.json',
};

async function pushPalette(server: string, options: { omitServer?: boolean; ancillary?: string } = {}): Promise<Request> {
  const encoder = new TextEncoder();
  const publicFiles = {
    [releaseFiles.component]: 'component',
    [releaseFiles.asset]: options.ancillary ?? '<svg/>',
    ...(options.ancillary ? { [releaseFiles.styles]: options.ancillary } : {}),
  };
  const privateFiles = {
    ...(options.omitServer ? {} : { [releaseFiles.server]: server }),
    ...(options.ancillary ? { [releaseFiles.sourceMap]: options.ancillary } : {}),
  };
  const describe = (files: Record<string, string>) => Promise.all(Object.entries(files).map(async ([key, text]) => ({
    key, sha256: await hashOf(text), size: encoder.encode(text).byteLength,
  })));
  const entries = (side: string, files: Record<string, string>) => Object.entries(files).map(([key, text]) => ({
    name: `${side}/${key}`, data: encoder.encode(text),
  }));
  const manifest = {
    catalogs: {
      public: [{
        id: 'project@1.0.0/asset/component', reference: { namespace: 'project', type: 'component', name: 'asset', version: '1.0.0' },
        dependencies: [], assets: ['logo.svg'], integrity: await sriOf(encoder.encode(publicFiles[releaseFiles.component])),
      }],
      private: [{
        id: 'project@1.0.0/data/server', reference: { namespace: 'project', type: 'server', name: 'data', version: '1.0.0' },
        dependencies: [], assets: [], integrity: await sriOf(encoder.encode(server)),
      }],
    },
    files: { public: await describe(publicFiles), private: await describe(privateFiles) },
  };
  return new Request('https://api.test/api/server-action/code/push', {
    method: 'POST', headers: { [PUBLISH_TARGET_HEADER]: JSON.stringify({ name: 'palettes/project', palette: 'project' }) },
    body: writeTar([{ name: 'release.json', data: encoder.encode(JSON.stringify(manifest)) },
      ...entries('public', publicFiles), ...entries('private', privateFiles)]),
  });
}


describe.each(['fs', 's3'] as const)('palette publication retry via %s', (adapter) => {
  it.each([
    'private/releases/bindings/project@1.0.0/manifest.json',
    'public/' + releaseFiles.component,
    'public/deps/index.json',
    'public/index.json',
    'private/index.json',
  ])('resumes after interruption at %s without replacing bound bytes', async (stop) => {
    const storage = paletteRetryStore(adapter);
    try {
      const first = await pushPalette('original');
      const bytes = new Uint8Array(await first.clone().arrayBuffer());
      const f = await setup('palettes/project', true, { send: storage.send, payloadDigest: await hashOf(new TextDecoder().decode(bytes)) });
      storage.interrupt(stop);
      expect((await code.fetch(first, { CODE_IO: f.port })).status).toBe(503);
      storage.interrupt('');
      const retry = (request: Request, action: 'plan' | 'push' = 'push') => retryPaletteCatalogue(f.config, {
        request, action, projectId: f.projectId, authorize: vi.fn(async () => {}),
        target: { name: 'palettes/project', palette: 'project', providers: [], requireClean: false },
      });
      const originalWrites = [...storage.writes];
      const changed = await pushPalette('modified');
      if (stop === 'public/index.json' || stop === 'private/index.json') {
        expect(await (await retry(await pushPalette('original')))?.json()).toMatchObject({ error: { code: 'RELEASE_IN_PROGRESS' } });
        expireLegacyLease(f);
        const plan = await retry(new Request('https://api.test/plan', { method: 'POST', body: new Uint8Array(parseTar(bytes)[0].data) }), 'plan');
        expect(await plan?.json()).toMatchObject({ need: { private: [releaseFiles.server] } });
        expect((await retry(changed))?.status).toBe(409);
        const server = 'private/' + releaseFiles.server;
        await storage.origin.put('code', server, 'tampered');
        expect((await retry(await pushPalette('original')))?.status).toBe(409);
        await storage.origin.put('code', server, 'original');
      } else {
        expect((await code.fetch(changed, { CODE_IO: await f.anotherPort() })).status).toBe(409);
      }
      expect(storage.writes).toEqual(originalWrites);
      expect(await retry(await pushPalette('original'))).toBeNull();
      const completed = await code.fetch(await pushPalette('original'), { CODE_IO: await f.anotherPort() });
      expect(completed.status).toBe(200);
      for (const side of ['public', 'private']) {
        const index = await (await storage.origin.get('code', side + '/index.json')).json();
        expect(index.palettes.project.versions).toEqual(['1.0.0']);
      }
      expect(await (await storage.origin.get('code', 'private/' + releaseFiles.server)).text()).toBe('original');
      expect(storage.writes.filter((key) => key === 'public/' + releaseFiles.component)).toHaveLength(1);
      expect(f.db.prepare('SELECT operation_id FROM project_io_operations WHERE state=\'uncertain\'').all()).toEqual([]);
    } finally {
      storage.close();
    }
  });
});

describe('immutable package release on weak artifact storage', () => {
  it.each([false, true])('binds both sides before exposure and resumes identical bytes (alternate private store: %s)', async (alternate) => {
    const f = await setup();
    f.control.weakArtifacts = true;
    const reached = Promise.withResolvers<void>();
    const interrupt = Promise.withResolvers<void>();
    f.control.afterArtifact = async () => {
      reached.resolve();
      await interrupt.promise;
      throw new Error('Artifact acknowledgement interrupted');
    };
    const first = code.fetch(await pushPalette('accepted server'), { CODE_IO: f.port });
    await Promise.race([reached.promise, first.then(async (response) => {
      throw new Error(`The first release did not reach artifact storage: ${response.status} ${await response.text()}`);
    })]);
    try {
      const marker = 'releases/bindings/project%401.0.0/manifest.json';
      const privateBinding = f.objects.get('/code/private/' + marker)!;
      expect(f.objects.get('/code/public/' + marker)).toBe(await hashOf(privateBinding));
      expect(Object.keys(JSON.parse(privateBinding).public).sort()).toEqual([releaseFiles.asset, releaseFiles.component, releaseFiles.manifest].sort());
      expect(Object.keys(JSON.parse(privateBinding).private).sort()).toEqual([releaseFiles.manifest, releaseFiles.server].sort());
      const connector = f.privateStore.connector;
      if (connector.transport !== 's3') throw new Error('Missing fixture connector');
      const competingPort = await f.anotherPort(alternate ? { ...f.privateStore, connector: { ...connector, prefix: 'other-private/' } } : f.privateStore);
      const conflicting = await code.fetch(await pushPalette('different server'), { CODE_IO: competingPort });
      expect(conflicting.status).toBe(409);
      expect([...f.objects.values()]).not.toContain('different server');
    } finally {
      interrupt.resolve();
    }
    expect((await first).status).toBe(503);
    f.control.afterArtifact = undefined;

    const incomplete = await code.fetch(await pushPalette('accepted server', { omitServer: true }), { CODE_IO: await f.anotherPort() });
    expect(incomplete.status).toBe(409);
    expect(await incomplete.json()).toMatchObject({ refused: expect.stringContaining(releaseFiles.server) });

    const resumed = await code.fetch(await pushPalette('accepted server'), { CODE_IO: await f.anotherPort() });
    expect(resumed.status).toBe(200);
    const { send } = f;
    const publicStore = { get: (key: string) => send(`https://s3.test/code/public/${key.split('/').map(encodeURIComponent).join('/')}`) };
    const manifest = await (await publicStore.get(releaseFiles.manifest)).json();
    expect(await readStoreCatalog(publicStore)).toEqual(manifest.entities);
    const publicModule = await publicStore.get(releaseFiles.component);
    expect(await sriOf(new Uint8Array(await publicModule.arrayBuffer()))).toBe(manifest.entities[0].integrity);
    expect(manifest.entities[0].assets).toEqual(['logo.svg']);
    expect(await (await publicStore.get(releaseFiles.asset)).text()).toBe('<svg/>');
    const privateModule = f.objects.get('/code/private/' + releaseFiles.server.replace('@', '%40'));
    expect(privateModule).toBe('accepted server');
    const privateManifest = JSON.parse(f.objects.get('/code/private/' + releaseFiles.manifest.replace('@', '%40'))!);
    expect(privateManifest.entities[0].integrity).toBe(await sriOf(new TextEncoder().encode(privateModule)));
  });

  it('refuses different legacy bytes across both sides before creating any release artifact', async () => {
    const f = await setup();
    f.control.weakArtifacts = true;
    const legacy = '/code/private/' + releaseFiles.server.replace('@', '%40');
    f.objects.set(legacy, 'legacy server');
    const attempted = await code.fetch(await pushPalette('new server'), { CODE_IO: f.port });
    expect(attempted.status).toBe(409);
    expect(f.objects.get(legacy)).toBe('legacy server');
    expect([...f.objects.keys()].some((key) => key.startsWith('/code/public/project%40'))).toBe(false);
    expect([...f.objects.keys()].some((key) => key.includes('/releases/bindings/project%40'))).toBe(false);
  });

  it('refuses changed auxiliary files even when a published descriptor is planned as already released', async () => {
    const f = await setup();
    f.control.weakArtifacts = true;
    const accepted = await code.fetch(await pushPalette('server', { ancillary: 'original' }), { CODE_IO: f.port });
    expect(accepted.status).toBe(200);
    const before = f.physical.length;
    const repeated = await code.fetch(await pushPalette('server', { ancillary: 'changed' }), { CODE_IO: await f.anotherPort() });
    expect(repeated.status).toBe(409);
    expect(await repeated.json()).toMatchObject({ refused: expect.stringContaining('bound to other bytes') });
    expect(f.physical.slice(before).some((item) => item.method === 'PUT' && decodeURIComponent(item.path).includes('project@'))).toBe(false);
    for (const [side, key] of [['public', releaseFiles.asset], ['public', releaseFiles.styles], ['private', releaseFiles.sourceMap]]) {
      expect(f.objects.get(`/code/${side}/${key.replace('@', '%40')}`)).toBe('original');
    }
  });
});

describe('operator settlement of an old publication with only index witnesses', () => {
  it('settles an expired publication through the operator route without rewriting either index or inventing an audit record', async () => {
    const f = await legacyPublication(true);
    expireLegacyLease(f);
    const before = f.physical.length, originalObjects = new Map(f.objects);
    const originalSteps = f.db.prepare('SELECT * FROM project_io_steps ORDER BY step_id').all();
    const recovered = await operatorReconcile(f);
    expect(await recovered?.json()).toMatchObject({
      catalogueOperationId: f.operation.id, state: 'completed', evidence: 'confirmed_index_pair',
    });
    expect(recovered?.status).toBe(200);
    expect(f.physical.slice(before).map(({ method, path }) => [method, path])).toEqual(expect.arrayContaining([
      ['GET', '/code/public/index.json'], ['GET', '/code/private/index.json'],
    ]));
    const repeated = await operatorReconcile(f);
    expect(repeated?.status).toBe(200);
    expect(await repeated?.json()).toMatchObject({ state: 'completed' });
    expect(f.physical.slice(before).every(({ method }) => method === 'GET')).toBe(true);
    expect(f.objects).toEqual(originalObjects);
    expect(f.db.prepare('SELECT * FROM project_io_catalogue_traces').all()).toEqual([]);
    expect(f.db.prepare('SELECT * FROM project_io_steps ORDER BY step_id').all()).toEqual(originalSteps);
    expect(f.db.prepare('SELECT state FROM project_io_catalogues').get()?.state).toBe('completed');
    expect(f.db.prepare('SELECT state FROM project_io_operations').get()?.state).toBe('completed');
  });

  it('requires current operator authorization before examining either index', async () => {
    const f = await legacyPublication();
    expireLegacyLease(f);
    const before = f.physical.length;
    expect(await f.manager.revoke(f.initial.proof.sessionId, f.person.id)).toBe(true);
    await expect(operatorReconcile(f)).rejects.toMatchObject({ status: expect.toBeOneOf([401, 403]) });
    expect(f.physical).toHaveLength(before);
    expect(f.db.prepare('SELECT state FROM project_io_catalogues').get()?.state).not.toBe('completed');
    expect(f.db.prepare('SELECT state FROM project_io_operations').get()?.state).not.toBe('completed');
  });

  const nonIndexStep = 'WHERE step_id NOT IN (SELECT step_id FROM project_io_catalogue_index_steps)';
  const rejected: ReadonlyArray<readonly [string, (fixture: TCodeIoFixture) => void]> = [
    ['missing private index witness', (f) => {
      f.db.prepare('DELETE FROM project_io_catalogue_index_steps WHERE side=\'private\'').run();
    }],
    ['duplicate public index witness', (f) => {
      f.db.prepare(`INSERT INTO project_io_catalogue_index_steps(operation_id, step_id, side, body_hash)
        SELECT operation_id, step_id, 'public', (SELECT body_hash FROM project_io_catalogue_index_steps WHERE side='public')
        FROM project_io_steps ${nonIndexStep}`).run();
    }],
    ['recorded NULL status', (f) => {
      f.db.prepare(`UPDATE project_io_steps SET result_status=NULL ${nonIndexStep}`).run();
    }],
    ['recorded non-2xx index status', (f) => {
      f.db.prepare('UPDATE project_io_steps SET result_status=412 WHERE step_id IN (SELECT step_id FROM project_io_catalogue_index_steps WHERE side=\'private\')').run();
    }],
    ['unconfirmed artifact step', (f) => {
      f.db.prepare(`UPDATE project_io_steps SET state='claimed', result_status=NULL ${nonIndexStep}`).run();
    }],
    ['changed index bytes', (f) => {
      f.objects.set('/code/private/index.json', '{"version":1,"palettes":{}}');
    }],
    ['changed source generation', (f) => {
      f.db.prepare('UPDATE project_resource_catalogues SET source_generation=source_generation+1 WHERE project_id=?').run(f.projectId);
    }],
    ['disabled source pin', (f) => {
      f.db.prepare('UPDATE root_source_pins SET enabled=0 WHERE deployment_id=?').run('legacy-code-release');
    }],
    ['active lease', (f) => {
      f.db.prepare('UPDATE project_io_catalogues SET deadline_ms=?').run(f.now() + 10_000);
    }],
  ];

  it.each(rejected)('does not settle with %s', async (_reason, invalidate) => {
    const f = await legacyPublication(true);
    expireLegacyLease(f);
    invalidate(f);
    const before = f.physical.length;
    const status = await operatorReconcile(f).then((response) => response?.status, (error: unknown) => {
      if (error instanceof IdentityError) return error.status;
      throw error;
    });
    expect([409, 503]).toContain(status);
    expect(f.physical.slice(before).every(({ method }) => method === 'GET')).toBe(true);
    expect(f.db.prepare('SELECT * FROM project_io_catalogue_traces').all()).toEqual([]);
    expect(f.db.prepare('SELECT state FROM project_io_catalogues').get()?.state).not.toBe('completed');
    expect(f.db.prepare('SELECT state FROM project_io_operations').get()?.state).not.toBe('completed');
  });
});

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

    const reconcile = () => operatorReconcile(f);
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

  it('reconciles an interrupted push when S3/R2 returns a weak ETag (W/"...") for unchanged index.json', async () => {
    const f = await setup();
    const oldIndex = JSON.stringify({ version: 1, palettes: { project: { latest: '0.0.1', versions: ['0.0.1'] } } });
    f.objects.set('/code/public/index.json', oldIndex);
    f.objects.set('/code/private/index.json', oldIndex);
    f.control.weakIndexEtag = true;
    f.control.interruptPrivate = true;

    const pubBody = new TextEncoder().encode('export default 1;');
    const privBody = new TextEncoder().encode('export default { fetch() { return new Response("ok"); } };');
    const pubKey = 'project@1.0.0/asset/asset.component.js';
    const privKey = 'project@1.0.0/asset/asset.server.mjs';
    const req = new Request('https://api.test/api/server-action/code/push', {
      method: 'POST',
      headers: { [PUBLISH_TARGET_HEADER]: JSON.stringify({ name: 'palettes/project', palette: 'project' }) },
      body: writeTar([
        {
          name: 'release.json',
          data: new TextEncoder().encode(JSON.stringify({
            catalogs: {
              public: [{ id: 'project@1.0.0/asset/component', reference: { type: 'component', namespace: 'project', name: 'asset', version: '1.0.0' }, dependencies: [], assets: [], integrity: await sriOf(pubBody) }],
              private: [{ id: 'project@1.0.0/asset/server', reference: { type: 'server', namespace: 'project', name: 'asset', version: '1.0.0' }, dependencies: [], assets: [], integrity: await sriOf(privBody) }],
            },
            files: {
              public: [{ key: pubKey, size: pubBody.length, sha256: await hashOf(new TextDecoder().decode(pubBody)) }],
              private: [{ key: privKey, size: privBody.length, sha256: await hashOf(new TextDecoder().decode(privBody)) }],
            },
            provenance: { dirty: false },
          })),
        },
        { name: `public/${pubKey}`, data: pubBody },
        { name: `private/${privKey}`, data: privBody },
      ]),
    });

    const pushed = await code.fetch(req, { CODE_IO: f.port });
    expect(pushed.ok).toBe(false);
    expect(f.db.prepare('SELECT state FROM project_io_catalogues').get()?.state).toBe('uncertain');
    // Public index already updated to 1.0.0, private index still holds 0.0.1 with Weak ETag W/"fixture".
    expect(f.objects.get('/code/public/index.json')).toContain('"1.0.0"');
    expect(f.objects.get('/code/private/index.json')).toBe(oldIndex);

    f.db.prepare('UPDATE project_io_catalogues SET deadline_ms=0').run();
    f.control.interruptPrivate = false;
    const recovered = await reconcileCatalogue(f.config, f.operation.id, { authorize: vi.fn(async () => {}), send: f.send });
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toMatchObject({ state: 'completed' });
    expect(f.db.prepare('SELECT state FROM project_io_catalogues').get()?.state).toBe('completed');
    expect(f.db.prepare('SELECT state FROM project_io_operations').get()?.state).toBe('completed');
    expect(f.objects.get('/code/private/index.json')).toContain('"1.0.0"');
  });

  it('reconciles expired pre-catalogue uncertain operations via POST /v1/operator/reconcile and unblocks subsequent releases', async () => {
    const f = await setup('palettes/project');
    // 1. Live (unexpired) pre-catalogue uncertain operation must NOT be settled prematurely -> 409 operation_active.
    f.db.prepare('INSERT INTO project_io_steps VALUES(?,?,?,?,?,?,?)').run(f.operation.id, 'pre-live', 'n1', 'a'.repeat(64), 'confirmed', f.now(), 200);
    f.db.prepare('UPDATE project_io_operations SET state=\'uncertain\' WHERE operation_id=?').run(f.operation.id);
    expect(f.db.prepare('SELECT COUNT(*) AS c FROM project_io_catalogues').get()?.c).toBe(0);

    const stillActive = await operatorReconcile(f);
    expect(stillActive?.status).toBe(409);
    expect(await stillActive?.json()).toMatchObject({ catalogueOperationId: f.operation.id, state: 'operation_active' });

    // 2. Expired pre-catalogue uncertain operation (like a timed-out push before index.json phase) IS settled safely.
    const expiredId = 'pre-cat-expired-1';
    f.db.prepare(`INSERT INTO project_io_operations(operation_id,nonce,capability_hash,project_id,target_name,permission,source_key,source_generation,
      provider_generation,payload_digest,credential_key,original_proof,source_policy,credential_end_ms,state,created_at_ms)
      VALUES(?,?,?,?,?,'code.release',?,1,?,?,?,?,NULL,0,'uncertain',0)`)
      .run(expiredId, 'n2', 'c'.repeat(64), f.projectId, 'palettes/@mosetta/editor', f.operation.target.sourceKey, f.operation.target.providerGeneration, 'a'.repeat(64), 'b'.repeat(64), '{}');
    f.db.prepare('INSERT INTO project_io_steps VALUES(?,?,?,?,?,?,?)').run(expiredId, 'pre-1', 'n2', 'a'.repeat(64), 'confirmed', 0, 200);

    const callOperator = (body: object) => {
      const providers = () => f.providers;
      const roles = new RegistryProjectAuthorization(f.registry, providers, f.permissions, f.now);
      const operator = new CurrentProjectAccess(f.sessions, f.sessions, roles, f.now);
      const target = () => ({ cabinetProjectId: f.projectId, operatorPermission: 'code.release', open: () => rpcOf(f.db) });
      const codeIo = () => ({
        ...f.config,
        cabinetProjectId: f.projectId,
        ttlMs: 10_000,
        verifier: f.verifier,
        providers,
        permissions: f.permissions,
        sources: { bind: vi.fn(), check: vi.fn() },
      });
      return handleApiOperatorRoute(new Request('https://api.test/v1/operator/reconcile', {
        method: 'POST',
        headers: { authorization: `Bearer ${f.tokens.accessToken}` },
        body: JSON.stringify(body),
      }), {
        target,
        codeIo,
        internalSecret: undefined,
        platformBinding: () => null,
        createIdentity: (request) => ({
          caller: async (id, options) => {
            const proof = await f.verifier.verify(request.headers.get('authorization')!.slice('Bearer '.length));
            return { proof, current: await operator.read(proof, id, options), person: f.person };
          },
          person: vi.fn(),
          bindInvocation: vi.fn(),
          sites: vi.fn(),
          forward: vi.fn(),
        }),
      });
    };

    const settled = await callOperator({ catalogueOperationId: expiredId });
    expect(settled?.status).toBe(200);
    expect(await settled?.json()).toMatchObject({ catalogueOperationId: expiredId, state: 'completed', evidence: 'expired_pre_catalogue' });
    expect(f.db.prepare('SELECT state FROM project_io_operations WHERE operation_id=?').get(expiredId)?.state).toBe('completed');

    // Repeat call is idempotent 200 completed.
    const repeated = await callOperator({ catalogueOperationId: expiredId });
    expect(repeated?.status).toBe(200);
    expect(await repeated?.json()).toMatchObject({ catalogueOperationId: expiredId, state: 'completed' });

    // 3. General sweep (without catalogueOperationId) settles expired pre-catalogue active/uncertain rows and leaves live row untouched.
    const orphanedActiveId = 'pre-cat-expired-active';
    f.db.prepare(`INSERT INTO project_io_operations(operation_id,nonce,capability_hash,project_id,target_name,permission,source_key,source_generation,
      provider_generation,payload_digest,credential_key,original_proof,source_policy,credential_end_ms,state,created_at_ms)
      VALUES(?,?,?,?,?,'code.edit',?,1,?,?,?,?,NULL,0,'active',0)`)
      .run(orphanedActiveId, 'n3', 'c'.repeat(64), f.projectId, 'palettes/acme', f.operation.target.sourceKey, f.operation.target.providerGeneration, 'a'.repeat(64), 'b'.repeat(64), '{}');

    const sweep = await callOperator({ projectId: f.projectId });
    expect(sweep?.status).toBe(200);
    expect(await sweep?.json()).toMatchObject({ ok: true, settledPreCatalogueOperations: 1 });
    expect(f.db.prepare('SELECT state FROM project_io_operations WHERE operation_id=?').get(orphanedActiveId)?.state).toBe('completed');
    expect(f.db.prepare('SELECT state FROM project_io_operations WHERE operation_id=?').get(f.operation.id)?.state).toBe('uncertain');
  });
});
