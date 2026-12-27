import { IdentityError } from '@mosetta/identity';
import { writeTar } from '@mosetta/tar';
import type { IProjectRecord, IProjectRegistry, ISqlDatabase } from '@mosetta/tenancy';
import { describe, expect, it, vi } from 'vitest';
import {
  SOURCE_LIMITS,
  filesOf,
  readHead,
  readSnapshot,
  sourcePathIssue,
  writeSnapshot,
} from '../src/palettes/paletteSources';
import type { ISourceStore } from '../src/palettes/paletteSources';
import { handleSourcesRoute } from '../src/platform/apiSources';
import type { IApiHost, IPublishTarget } from '../src/platform/apiConfig';
import {
  portablePlatformControlAuthorityOf,
  portableProjectAuthorizationSourceOf,
} from '../src/wiring/platformWiringControl';
import {
  platformDistributions,
  portableProjectConfigOf,
  portableProvisioningOf,
  projectSecretsOf,
  serveDedicatedProject,
} from '../src/wiring/projectWiring';
import { HostPlatformUnavailableError } from '../src/errors';
import { ProjectConfigError } from '../src/host/hostConfigTypes';

const SEAL_KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => (i * 7 + 1) % 256)));

function createInMemorySourceStore(): {
  files: Map<string, { body: Uint8Array; etag: string }>;
  store: ISourceStore & { finish(): Promise<void>; abandon(): Promise<void> };
  finish: ReturnType<typeof vi.fn>;
  abandon: ReturnType<typeof vi.fn>;
} {
  const files = new Map<string, { body: Uint8Array; etag: string }>();
  let seq = 0;
  const finish = vi.fn().mockResolvedValue(undefined);
  const abandon = vi.fn().mockResolvedValue(undefined);
  const store: ISourceStore & { finish(): Promise<void>; abandon(): Promise<void> } = {
    get: (key: string) => Promise.resolve().then(() => {
      const entry = files.get(key);
      if (!entry) return new Response('Not Found', { status: 404 });
      return new Response(new Uint8Array(entry.body), { status: 200, headers: { etag: entry.etag } });
    }),
    put: (key: string, body: string | Uint8Array, meta) => Promise.resolve().then(() => {
      const existing = files.get(key);
      if (meta?.ifNoneMatch === '*' && existing) return new Response(null, { status: 412 });
      if (meta?.ifMatch && existing?.etag !== meta.ifMatch) return new Response(null, { status: 412 });
      seq += 1;
      const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(body);
      const etag = `"etag-${seq}"`;
      files.set(key, { body: bytes, etag });
      return new Response(null, { status: 200, headers: { etag } });
    }),
    finish,
    abandon,
  };
  return { files, store, finish, abandon };
}

describe('paletteSources', () => {
  it('validates source paths with sourcePathIssue', () => {
    expect(sourcePathIssue('')).toContain('1 to 256');
    expect(sourcePathIssue('a'.repeat(257))).toContain('1 to 256');
    expect(sourcePathIssue('/abs/file.ts')).toContain('relative path');
    expect(sourcePathIssue('a\\b.ts')).toContain('relative path');
    expect(sourcePathIssue('src//a.ts')).toContain('no empty');
    expect(sourcePathIssue('src/./a.ts')).toContain('no empty');
    expect(sourcePathIssue('src/../a.ts')).toContain('no empty');
    expect(sourcePathIssue('node_modules/pkg/index.js')).toContain('node_modules/');
    expect(sourcePathIssue('dist/out.js')).toContain('dist/');
    expect(sourcePathIssue('.git/HEAD')).toContain('.git/');
    expect(sourcePathIssue('src/index.ts')).toBeNull();
  });

  it('reads/writes snapshots, archives history, and handles errors and conflicts', async () => {
    const { store, files } = createInMemorySourceStore();

    // Empty store
    expect(await readHead(store, 'acme')).toBeNull();
    expect(await readSnapshot(store, 1, 'acme')).toBeNull();

    // Base mismatch on empty store
    const badBase = await writeSnapshot(store, { base: 1, write: { 'a.ts': 'x' }, by: 'u1' }, 'acme');
    expect(badBase).toMatchObject({ ok: false, code: 'BASE_MOVED', head: null });

    // Invalid path & oversized file
    const badPath = await writeSnapshot(store, { base: null, write: { '../evil.ts': 'x' }, by: 'u1' }, 'acme');
    expect(badPath).toMatchObject({ ok: false, code: 'BAD_SOURCES' });
    const tooBig = await writeSnapshot(store, { base: null, write: { 'big.txt': 'a'.repeat(SOURCE_LIMITS.fileBytes + 1) }, by: 'u1' }, 'acme');
    expect(tooBig).toMatchObject({ ok: false, code: 'BAD_SOURCES' });

    // First snapshot with start + write + remove
    const w1 = await writeSnapshot(store, {
      base: null,
      start: { 'package.json': '{"name":"acme","version":"0.0.1"}', 'old.txt': 'bye' },
      write: { 'src/index.ts': 'export const x = 1;' },
      remove: ['old.txt'],
      by: 'github:alice',
    }, 'acme');
    expect(w1.ok).toBe(true);
    if (!w1.ok) throw new Error('expected ok');
    expect(w1.snapshot.n).toBe(1);

    const head1 = await readHead(store, 'acme');
    expect(head1?.snapshot.n).toBe(1);
    expect(await filesOf(store, head1!.snapshot)).toEqual({
      'package.json': '{"name":"acme","version":"0.0.1"}',
      'src/index.ts': 'export const x = 1;',
    });

    // Second snapshot archives snapshot 1
    const w2 = await writeSnapshot(store, {
      base: 1,
      write: { 'src/index.ts': 'export const x = 2;' },
      by: 'github:alice',
      note: 'edit',
    }, 'acme');
    expect(w2.ok).toBe(true);
    if (!w2.ok) throw new Error('expected ok');
    expect(w2.snapshot.n).toBe(2);

    // readSnapshot for head (2) and archived (1)
    expect((await readSnapshot(store, 2, 'acme'))?.n).toBe(2);
    expect((await readSnapshot(store, 1, 'acme'))?.n).toBe(1);

    // Missing ETag / upstream 500 errors
    const badHeadStore: ISourceStore = {
      get: () => Promise.resolve(new Response('{}', { status: 200 })),
      put: () => Promise.resolve(new Response(null, { status: 500 })),
    };
    await expect(readHead(badHeadStore)).rejects.toBeInstanceOf(HostPlatformUnavailableError);

    const errStore: ISourceStore = {
      get: () => Promise.resolve(new Response('err', { status: 500 })),
      put: () => Promise.resolve(new Response(null, { status: 500 })),
    };
    await expect(readHead(errStore)).rejects.toBeInstanceOf(HostPlatformUnavailableError);

    // Missing blob error in filesOf
    files.clear();
    await expect(filesOf(store, w2.snapshot)).rejects.toBeInstanceOf(HostPlatformUnavailableError);
  });
});

describe('apiSources handleSourcesRoute', () => {
  const target: IPublishTarget = {
    name: 'palettes/acme',
    palette: 'acme',
    project: 'alpha',
    providers: [],
    requireClean: false,
  };

  function makeHost(
    mem: ReturnType<typeof createInMemorySourceStore>,
    overrides: Partial<IApiHost> = {},
  ): IApiHost {
    return {
      identity: {
        person: () => Promise.resolve(({ id: 'u1', via: 'github', login: 'alice' })),
        caller: () => Promise.resolve(({
          person: { id: 'u1', via: 'github', login: 'alice' },
          proof: { tokenId: 'tok-1', kind: 'session', sessionId: 's1', via: ['github'] },
          current: {
            projectId: 'p1',
            scopeIds: ['*'],
            may: [
              { projectId: 'p1', permission: 'code.edit', scopeId: '*' },
              { projectId: 'p1', permission: 'code.release', scopeId: '*' },
            ],
          },
        })),
      } as unknown as IApiHost['identity'],
      registry: {
        byId: () => Promise.resolve(({ id: 'p1', subdomain: 'alpha', status: 'active', ready: true }) as IProjectRecord),
        bySubdomain: () => Promise.resolve(({ id: 'p1', subdomain: 'alpha', status: 'active', ready: true }) as IProjectRecord),
        byNamespace: () => Promise.resolve(null),
        palette: () => Promise.resolve(({ id: 'pal-1', projectId: 'p1', brand: 'acme' })),
      } as unknown as IProjectRegistry,
      captureTarget: vi.fn().mockResolvedValue(undefined),
      cabinetProjectId: 'cab-1',
      operatorPermission: 'platform.operate',
      targets: new Map(),
      fullIdOf: vi.fn().mockResolvedValue('@mosetta/api@1.0.0/code/server'),
      run: vi.fn().mockImplementation(() => Promise.resolve(Response.json({ ok: true, id: 'rel-1' }))),
      paletteTarget: vi.fn().mockResolvedValue(target),
      ensurePalette: vi.fn().mockResolvedValue({ ok: true, paletteId: 'pal-1' }),
      sourcesOf: vi.fn().mockResolvedValue(mem.store),
      templateOf: vi.fn().mockResolvedValue({ 'package.json': '{"name":"acme","version":"0.0.1"}' }),
      releasedOf: vi.fn().mockResolvedValue(['acme@0.0.1']),
      lookLink: vi.fn().mockResolvedValue('https://preview.test/draft'),
      build: vi.fn().mockImplementation(() => Promise.resolve().then(() => {
        const enc = new TextEncoder();
        const tarBytes = writeTar([
          { name: 'report.json', data: enc.encode(JSON.stringify({ ok: true, ms: 42, output: 'built', times: { build: 42 } })) },
          { name: 'pnpm-lock.yaml', data: enc.encode('lockfileVersion: 9.0\n') },
          { name: 'dist/index.js', data: enc.encode('export default {};') },
        ]);
        return new Response(new Uint8Array(tarBytes), { status: 200, headers: { 'content-type': 'application/x-tar' } });
      })),
      ...overrides,
    };
  }

  it('handles released, sources GET/POST, check, draft, release, lock, and error paths', async () => {
    const mem = createInMemorySourceStore();
    const host = makeHost(mem);

    // Missing target -> 404
    const noTarget = await handleSourcesRoute({
      request: new Request('https://api.test/v1/palettes/acme/sources'),
      host: makeHost(mem, { paletteTarget: vi.fn().mockResolvedValue(null) }),
      brand: 'acme',
      what: 'sources',
      sharedForgeCache: undefined,
    });
    expect(noTarget.status).toBe(404);

    // Mismatched brand -> FORBIDDEN
    await expect(handleSourcesRoute({
      request: new Request('https://api.test/v1/palettes/other/sources'),
      host,
      brand: 'other',
      what: 'sources',
      sharedForgeCache: undefined,
    })).rejects.toBeInstanceOf(IdentityError);

    // Missing sourcesOf -> 501
    const noSourcesOf = await handleSourcesRoute({
      request: new Request('https://api.test/v1/palettes/acme/sources'),
      host: makeHost(mem, { sourcesOf: undefined }),
      brand: 'acme',
      what: 'sources',
      sharedForgeCache: undefined,
    });
    expect(noSourcesOf.status).toBe(501);

    // GET released (empty sources)
    const relRes = await handleSourcesRoute({
      request: new Request('https://api.test/v1/palettes/acme/released'),
      host,
      brand: 'acme',
      what: 'released',
      sharedForgeCache: undefined,
    });
    expect(relRes.status).toBe(200);
    expect(await relRes.json()).toMatchObject({ paletteId: 'pal-1' });

    // GET sources when empty -> returns template
    const getEmpty = await handleSourcesRoute({
      request: new Request('https://api.test/v1/palettes/acme/sources'),
      host,
      brand: 'acme',
      what: 'sources',
      sharedForgeCache: undefined,
    });
    expect(getEmpty.status).toBe(200);
    expect(await getEmpty.json()).toMatchObject({ snapshot: null, files: { 'package.json': '{"name":"acme","version":"0.0.1"}' } });

    // GET invalid snapshot query & missing snapshot
    const badSnap = await handleSourcesRoute({
      request: new Request('https://api.test/v1/palettes/acme/sources?snapshot=abc'),
      host,
      brand: 'acme',
      what: 'sources',
      sharedForgeCache: undefined,
    });
    expect(badSnap.status).toBe(400);

    const missingSnap = await handleSourcesRoute({
      request: new Request('https://api.test/v1/palettes/acme/sources?snapshot=9'),
      host,
      brand: 'acme',
      what: 'sources',
      sharedForgeCache: undefined,
    });
    expect(missingSnap.status).toBe(404);

    // check & lock on empty sources -> 404 NO_SOURCES
    const checkEmpty = await handleSourcesRoute({
      request: new Request('https://api.test/v1/palettes/acme/check', { method: 'POST', body: '{}' }),
      host,
      brand: 'acme',
      what: 'check',
      sharedForgeCache: undefined,
    });
    expect(checkEmpty.status).toBe(404);

    const lockEmpty = await handleSourcesRoute({
      request: new Request('https://api.test/v1/palettes/acme/lock', { method: 'POST', body: '{}' }),
      host,
      brand: 'acme',
      what: 'lock',
      sharedForgeCache: undefined,
    });
    expect(lockEmpty.status).toBe(404);

    // POST sources bad body -> 400
    const postBad = await handleSourcesRoute({
      request: new Request('https://api.test/v1/palettes/acme/sources', { method: 'POST', body: JSON.stringify({ base: 'nope' }) }),
      host,
      brand: 'acme',
      what: 'sources',
      sharedForgeCache: undefined,
    });
    expect(postBad.status).toBe(400);

    // POST sources valid write -> 200
    const postOk = await handleSourcesRoute({
      request: new Request('https://api.test/v1/palettes/acme/sources', {
        method: 'POST',
        body: JSON.stringify({ base: null, write: { 'src/index.ts': 'export const a = 1;' } }),
      }),
      host,
      brand: 'acme',
      what: 'sources',
      sharedForgeCache: undefined,
    });
    expect(postOk.status).toBe(200);
    expect(mem.finish).toHaveBeenCalledOnce();

    // GET sources now returns snapshot 1
    const get1 = await handleSourcesRoute({
      request: new Request('https://api.test/v1/palettes/acme/sources?snapshot=1'),
      host,
      brand: 'acme',
      what: 'sources',
      sharedForgeCache: undefined,
    });
    expect(get1.status).toBe(200);
    expect((await get1.json() as { snapshot: number }).snapshot).toBe(1);

    // check with stale snapshot -> 409 BASE_MOVED
    const checkStale = await handleSourcesRoute({
      request: new Request('https://api.test/v1/palettes/acme/check', { method: 'POST', body: JSON.stringify({ snapshot: 99 }) }),
      host,
      brand: 'acme',
      what: 'check',
      sharedForgeCache: undefined,
    });
    expect(checkStale.status).toBe(409);

    // check without builder -> 501
    const checkNoBuilder = await handleSourcesRoute({
      request: new Request('https://api.test/v1/palettes/acme/check', { method: 'POST', body: '{}' }),
      host: makeHost(mem, { build: null }),
      brand: 'acme',
      what: 'check',
      sharedForgeCache: undefined,
    });
    expect(checkNoBuilder.status).toBe(501);

    // check happy path -> 200
    const checkOk = await handleSourcesRoute({
      request: new Request('https://api.test/v1/palettes/acme/check', { method: 'POST', body: '{}' }),
      host,
      brand: 'acme',
      what: 'check',
      sharedForgeCache: undefined,
    });
    expect(checkOk.status).toBe(200);
    expect(await checkOk.json()).toMatchObject({ ok: true, snapshot: 1 });

    // draft happy path -> 200
    const draftOk = await handleSourcesRoute({
      request: new Request('https://api.test/v1/palettes/acme/draft', {
        method: 'POST',
        body: JSON.stringify({ channel: 'feat', title: 'My draft', note: 'n1' }),
      }),
      host,
      brand: 'acme',
      what: 'draft',
      sharedForgeCache: undefined,
    });
    expect(draftOk.status).toBe(200);

    // release happy path -> 200 (settles package.json and pnpm-lock.yaml)
    const releaseOk = await handleSourcesRoute({
      request: new Request('https://api.test/v1/palettes/acme/release', { method: 'POST', body: '{}' }),
      host,
      brand: 'acme',
      what: 'release',
      sharedForgeCache: undefined,
    });
    expect(releaseOk.status).toBe(200);
    expect(await releaseOk.json()).toMatchObject({ ok: true, paletteId: 'pal-1', snapshot: 2 });
  });

  it('validates POST /sources body before opening sources.write and always abandons mutable sessions on failure', async () => {
    const mem = createInMemorySourceStore();
    const sourcesOf = vi.fn().mockResolvedValue(mem.store);
    const host = makeHost(mem, { sourcesOf });

    // Missing base / non-integer base / invalid JSON must return 400 without opening sourcesOf (no leaked BUSY lock).
    for (const rawBody of [JSON.stringify({ write: { 'a.ts': 'x' } }), JSON.stringify({ base: 'bad' }), '{broken']) {
      const res = await handleSourcesRoute({
        request: new Request('https://api.test/v1/palettes/acme/sources', { method: 'POST', body: rawBody }),
        host,
        brand: 'acme',
        what: 'sources',
        sharedForgeCache: undefined,
      });
      expect(res.status).toBe(400);
    }
    expect(sourcesOf).not.toHaveBeenCalled();

    // If an exception occurs after opening sources.write (e.g. templateOf throws), abandon() is guaranteed in finally.
    const failingHost = makeHost(mem, {
      sourcesOf,
      templateOf: () => Promise.reject(new Error('template storage unavailable')),
    });
    await expect(handleSourcesRoute({
      request: new Request('https://api.test/v1/palettes/acme/sources', {
        method: 'POST',
        body: JSON.stringify({ base: null, write: { 'src/index.ts': 'export const x = 1;' } }),
      }),
      host: failingHost,
      brand: 'acme',
      what: 'sources',
      sharedForgeCache: undefined,
    })).rejects.toThrow('template storage unavailable');
    expect(sourcesOf).toHaveBeenCalledWith(expect.objectContaining({ palette: 'acme' }), 'sources.write');
    expect(mem.abandon).toHaveBeenCalledOnce();
    expect(mem.finish).not.toHaveBeenCalled();
  });
});

describe('platformWiringControl and projectWiring', () => {
  it('covers portablePlatformControlAuthorityOf and portableProjectAuthorizationSourceOf guards', async () => {
    const fakeDb = {
      prepare: () => ({ bind: () => ({ first: () => Promise.resolve(({ ok: 1 })), all: () => Promise.resolve(({ results: [] })), run: () => Promise.resolve(({ meta: { changes: 0 } })) }) }),
      batch: () => Promise.resolve([]),
    } as unknown as ISqlDatabase;

    // Missing db / cabinet / sourcePolicyConfig -> undefined
    expect(portablePlatformControlAuthorityOf({
      database: null,
      cabinetProjectId: 'cab-1',
      hasSourcePolicyConfig: true,
      policies: () => undefined,
      platform: () => ({} as never),
      verifier: () => ({} as never),
      ttlMs: () => 1000,
      contentFetch: () => fetch,
      internalDatabase: () => null,
      hasInternalDatabase: false,
      templateData: undefined,
      createMediaBinding: vi.fn(),
      assertPublishedMedia: vi.fn(),
      internalMigrations: [],
    })).toBeUndefined();

    const authority = portablePlatformControlAuthorityOf({
      database: fakeDb,
      cabinetProjectId: 'cab-1',
      hasSourcePolicyConfig: true,
      policies: () => ({ bind: vi.fn().mockResolvedValue(null), check: vi.fn() }),
      platform: () => ({} as never),
      verifier: () => ({} as never),
      ttlMs: () => 1000,
      contentFetch: () => fetch,
      internalDatabase: () => null,
      hasInternalDatabase: false,
      templateData: undefined,
      createMediaBinding: vi.fn(),
      assertPublishedMedia: vi.fn(),
      internalMigrations: [],
    });
    expect(authority).toBeDefined();

    // portableProjectAuthorizationSourceOf
    const authSrc = portableProjectAuthorizationSourceOf({
      database: () => null,
      platform: () => ({
        registry: {
          byId: () => Promise.resolve(null),
          bySubdomain: () => Promise.resolve(null),
          memberships: () => Promise.resolve([]),
        } as unknown as IProjectRegistry,
        storeTemplate: [],
        projectsDomain: 'sites.mosetta.test',
        platformDomain: 'mosetta.test',
        cabinetOrigin: 'https://mosetta.test',
      }),
    });
    await expect(authSrc.mutationSnapshot('', 'p1')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(authSrc.mutationSnapshot('u1', 'p1')).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    await expect(authSrc.snapshot('', 'p1', true)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
  });

  it('covers projectSecretsOf, platformDistributions, portableProvisioningOf, portableProjectConfigOf, and serveDedicatedProject', async () => {
    const fakeDb = {} as ISqlDatabase;
    expect(projectSecretsOf(null, { SECRETS_KEY: SEAL_KEY })).toBeNull();
    expect(projectSecretsOf(fakeDb, {})).toBeNull();
    expect(projectSecretsOf(fakeDb, { SECRETS_KEY: SEAL_KEY })).not.toBeNull();

    // platformDistributions caches and handles non-ok
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ packages: {} }))
      .mockResolvedValueOnce(new Response('err', { status: 500 }));
    try {
      const loader1 = platformDistributions('https://cdn.test/');
      const d1 = await loader1();
      const d2 = await loader1();
      expect(d2).toBe(d1);
      const loader2 = platformDistributions('https://cdn2.test/');
      await expect(loader2()).rejects.toBeInstanceOf(HostPlatformUnavailableError);
    } finally {
      fetchSpy.mockRestore();
    }

    // portableProvisioningOf
    expect(portableProvisioningOf({}, null)).toBeNull();
    const templateJson = JSON.stringify([
      { name: 'pub', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://cdn.test/' } },
      { name: 'c', store: 'content', intent: 'read-write', connector: { transport: 'web', url: 'https://c.test/{subdomain}/' } },
    ]);
    const prov = portableProvisioningOf({
      PLATFORM_PROVIDERS: templateJson,
      PROJECTS_DOMAIN: 'sites.mosetta.test',
      PLATFORM_DOMAIN: 'mosetta.test',
      NEWCOMER_PROJECT_LIMIT: '5',
    }, fakeDb);
    expect(prov?.projectsDomain).toBe('sites.mosetta.test');
    expect(prov?.newcomerLimit).toBe(5);

    // portableProjectConfigOf requires CABINET_PROJECT when cabinet host
    expect(() => portableProjectConfigOf({
      PROVIDERS: templateJson,
      CABINET_SITE: 'https://platform.test',
    }, { registryDb: null })).toThrow(ProjectConfigError);

    const projCfg = portableProjectConfigOf({
      PROVIDERS: templateJson,
      PUBLIC_ORIGIN: 'https://app.test/',
      CABINET_ORIGIN: 'https://platform.test/',
      PROJECT_ID: 'proj-d1',
    }, { registryDb: null });
    expect(projCfg.projectId).toBe('proj-d1');
    expect(projCfg.cabinetOrigin).toBe('https://platform.test');

    // serveDedicatedProject short-circuits & error handling
    const disc = await serveDedicatedProject(new Request('https://app.test/.well-known'), {
      env: {},
      config: () => projCfg,
      runner: () => ({} as never),
      identityDiscovery: () => Response.json({ ok: true }),
    });
    expect(disc.status).toBe(200);

    const cfgErr = await serveDedicatedProject(new Request('https://app.test/'), {
      env: {},
      config: () => {
        throw new ProjectConfigError('bad'); 
      },
      runner: () => ({} as never),
    });
    expect(cfgErr.status).toBe(500);

    const browserRes = await serveDedicatedProject(new Request('https://app.test/'), {
      env: {},
      config: () => projCfg,
      runner: () => ({} as never),
      createIdentity: () => ({ handleBrowser: () => Promise.resolve(new Response('redir', { status: 302 })) } as never),
    });
    expect(browserRes.status).toBe(302);
  });
});
