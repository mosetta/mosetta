import { IdentityError } from '@mosetta/identity';
import type { AccessPassVerifier } from '@mosetta/identity';
import type { IStoreConnector } from '@mosetta/stores';
import { SqlRegistry } from '@mosetta/tenancy';
import type { IProjectRecord, IProjectRegistry, ISqlDatabase } from '@mosetta/tenancy';
import type { IBrowserBinding } from '@mosetta/web-scout';
import type { FactoryGate } from '@mosetta/server/factoryGate';
import { describe, expect, it, vi } from 'vitest';
import {
  PlatformRunnerPool,
  createPlatformInternalHttp,
  handlePlatformInternalRoutes,
} from '../src/wiring/platformWiringInternal';
import type { IPlatformInternalHttpOptions } from '../src/wiring/platformWiringInternal';
import {
  DEFAULT_API_NPM_REGISTRY,
  apiAuthorizationProvidersOf,
  apiIdentitySettingsOf,
  apiInternalSecretOf,
  apiPhotographerOf,
  portableApiCodeIoConfigOf,
  portableApiConfigOf,
  portableApiMigrationTargetOf,
} from '../src/wiring/apiWiringConfig';
import { handleApiSourceMap } from '../src/wiring/apiSourceMap';
import type { IPortableApiEnv } from '../src/wiring/apiWiringConfig';
import {
  movedAddress,
  projectConfigFor,
  repositoryReachOf,
} from '../src/wiring/platformWiringProject';
import type { IPortablePlatformConfig } from '../src/wiring/platformWiringConfig';
import {
  assertOkForwardResponse,
  createApiReady,
  createApiSiteReach,
} from '../src/wiring/apiWiringReach';
import { createApiCodeReach, createApiHost } from '../src/wiring/apiWiringHost';
import type { IApiIdentity } from '../src/platform/apiAccess';
import type { IProjectConfig } from '../src/platform/project';
import { ProjectConfigError } from '../src/host/hostConfigTypes';
import { INTERNAL_SECRET_HEADER } from '../src/internal/internalAuth';
import { PLATFORM_INTERNAL_PREFIX } from '../src/bridges/internalProps';
import type { IRootSourceAdmission } from '../src/bridges/sourcePolicyPort';

const HEX64 = 'a'.repeat(64);
const SECRET = 'wiring-test-secret';

const sampleProject: IProjectRecord = {
  id: 'proj-1',
  subdomain: 'alpha',
  status: 'active',
  mode: 'shared',
  storage: { bucket: 'b1', prefix: 'sites/alpha' },
  createdAt: '2026-01-01T00:00:00.000Z',
  publicOrigin: null,
  namespace: 'alpha-ns',
  disabledDistributions: [],
  ready: true,
  palettes: ['brand-a', 'brand-b'],
  paletteOwners: { 'brand-a': 'owner-a' },
};

const pubCodeProvider: IStoreConnector = {
  name: 'pub',
  store: 'public-code',
  intent: 'read-write',
  connector: { transport: 'web', url: 'https://cdn.test/code/' },
} as unknown as IStoreConnector;

const pubS3Provider: IStoreConnector = {
  name: 'pub-s3',
  store: 'public-code',
  intent: 'read-write',
  connector: {
    transport: 's3',
    endpoint: 'https://s3.test/',
    bucket: 'pub-bucket',
    prefix: 'pub/',
    accessKeyId: 'ak',
    secretAccessKey: 'sk',
    region: 'auto',
  },
} as unknown as IStoreConnector;

const privCodeProvider: IStoreConnector = {
  name: 'priv',
  store: 'private-code',
  intent: 'read-write',
  connector: {
    transport: 's3',
    endpoint: 'https://s3.test/',
    bucket: 'code-bucket',
    prefix: 'priv/',
    accessKeyId: 'ak',
    secretAccessKey: 'sk',
    region: 'auto',
  },
} as unknown as IStoreConnector;

const sampleProjectConfig: IProjectConfig = {
  providers: [pubCodeProvider, privCodeProvider],
  providerOrigin: 'https://cdn.test/code/',
  publicOrigin: 'https://api.test',
  sessionSecret: 'sess',
  authOrigin: 'https://auth.test',
  accountUrl: null,
  people: {} as IProjectConfig['people'],
  editPages: null,
  loader: {} as IProjectConfig['loader'],
  translator: {} as IProjectConfig['translator'],
  publicActions: false,
  projectId: 'proj-1',
  platformDomain: 'mosetta.test',
  cabinetOrigin: 'https://platform.mosetta.test',
  provisioning: null,
  repositories: null,
  secrets: null,
  telemetry: null,
  palettes: null,
  externalTileHosts: null,
  sitePortability: null,
  domains: null,
  members: null,
  scopes: null,
  siteCode: null,
  defaultServices: [],
  composition: null,
  disabledDistributions: [],
};

describe('platformWiringInternal', () => {
  it('PlatformRunnerPool caches, refreshes LRU order, and evicts oldest entry at max', () => {
    const pool = new PlatformRunnerPool(2);
    const r1 = { id: 1 } as unknown as FactoryGate;
    const r2 = { id: 2 } as unknown as FactoryGate;
    const r3 = { id: 3 } as unknown as FactoryGate;
    const make1 = vi.fn(() => r1);
    const make2 = vi.fn(() => r2);
    const make3 = vi.fn(() => r3);

    expect(pool.get('a', make1)).toBe(r1);
    expect(pool.get('b', make2)).toBe(r2);
    // Touch 'a' so 'b' becomes LRU
    expect(pool.get('a', make1)).toBe(r1);
    expect(make1).toHaveBeenCalledOnce();
    // Adding 'c' evicts 'b'
    expect(pool.get('c', make3)).toBe(r3);
    // 'b' must be recreated
    const make2Again = vi.fn(() => r2);
    expect(pool.get('b', make2Again)).toBe(r2);
    expect(make2Again).toHaveBeenCalledOnce();
  });

  it('createPlatformInternalHttp and handlePlatformInternalRoutes dispatch all internal endpoints and guards', async () => {
    const admission: IRootSourceAdmission = {
      slot: 'content',
      seal: { deploymentId: 'dep-1', revision: 1, pinId: HEX64 },
    } as IRootSourceAdmission;
    const personalAdmission: IRootSourceAdmission = {
      slot: 'personal',
      seal: { deploymentId: 'dep-1', revision: 1, pinId: HEX64 },
    } as IRootSourceAdmission;

    let hasPersonalRuntime = true;
    let hasControlAuthority = true;

    const options: IPlatformInternalHttpOptions = {
      internalSecret: SECRET,
      contentSourcePolicy: () => ({
        bind: vi.fn().mockResolvedValue(admission),
        check: vi.fn().mockResolvedValue(undefined),
      }),
      contentFor: () => ({
        handle: vi.fn().mockResolvedValue(Response.json({ ok: true, kind: 'content' })),
      }),
      siteIconFor: () => ({
        handle: vi.fn().mockResolvedValue(Response.json({ ok: true, kind: 'icon' })),
      }),
      projectMemoryFor: () => ({
        fetch: vi.fn().mockResolvedValue(Response.json({ ok: true, kind: 'memory' })),
      }),
      personalPlatformRuntime: () => (hasPersonalRuntime ? {
        policies: () => ({
          bind: vi.fn().mockResolvedValue(personalAdmission),
          check: vi.fn().mockResolvedValue(undefined),
        }),
      } as unknown as ReturnType<IPlatformInternalHttpOptions['personalPlatformRuntime']> : null),
      personalMemoryFetch: vi.fn().mockResolvedValue(Response.json({ ok: true, kind: 'personal' })),
      controlAuthority: () => (hasControlAuthority ? {
        admit: vi.fn().mockResolvedValue({ ok: true, value: personalAdmission }),
        check: vi.fn().mockResolvedValue({ ok: true, value: personalAdmission }),
        fetch: vi.fn().mockResolvedValue(Response.json({ ok: true, kind: 'control' })),
      } as unknown as ReturnType<IPlatformInternalHttpOptions['controlAuthority']> : undefined),
      resourceReadConfig: () => ({} as ReturnType<IPlatformInternalHttpOptions['resourceReadConfig']>),
      previewConfig: () => ({} as ReturnType<IPlatformInternalHttpOptions['previewConfig']>),
      previewReadConfig: () => ({
        database: {} as ISqlDatabase,
        providers: () => [],
      } as unknown as ReturnType<IPlatformInternalHttpOptions['previewReadConfig']>),
      contentFetch: () => vi.fn(),
      bindMedia: vi.fn().mockResolvedValue({ projectId: 'proj-1' }),
      serveMedia: vi.fn().mockResolvedValue(new Response('media-ok', { status: 200 })),
    };

    const internalHttp = createPlatformInternalHttp(options);
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) => new Request(`https://platform.internal${PLATFORM_INTERNAL_PREFIX}${path}`, {
      method: 'POST',
      headers: { [INTERNAL_SECRET_HEADER]: SECRET, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });

    // Content bind + command + invalid projectId + siteIcon
    const rBind = await internalHttp.handle(post('/content/bind', { target: { moduleId: 'm1' } }));
    expect(rBind?.status).toBe(200);

    const rCmd = await internalHttp.handle(post('/content/command', { projectId: 'proj-1', originalPass: 'a.b.c', body: '{}', source: admission }));
    expect(rCmd?.status).toBe(200);

    const rBadCmd = await internalHttp.handle(post('/content/command', { projectId: '', originalPass: null, body: '{}' }));
    expect(rBadCmd?.status).toBe(200);
    expect((await rBadCmd!.json() as { status: number }).status).toBe(400);

    const rIcon = await internalHttp.handle(post('/content/site-icon', { projectId: 'proj-1', originalPass: 'a.b.c', body: '{}' }));
    expect(rIcon?.status).toBe(200);

    // Project memory bind + command (with and without source)
    expect((await internalHttp.handle(post('/project-memory/bind', { target: { moduleId: 'm1' } })))?.status).toBe(200);
    const rMemNoSrc = await internalHttp.handle(post('/project-memory/command', { projectId: 'proj-1', originalPass: 'a.b.c', body: '{}' }));
    expect((await rMemNoSrc!.json() as { status: number }).status).toBe(403);
    const rMemOk = await internalHttp.handle(post('/project-memory/command', { projectId: 'proj-1', originalPass: 'a.b.c', body: '{}', source: admission }));
    expect((await rMemOk!.json() as { status: number }).status).toBe(200);

    // Personal admit / check (valid + wrong slot + null runtime) / invoke
    expect((await internalHttp.handle(post('/personal/admit', { target: { moduleId: 'm1' } })))?.status).toBe(200);
    expect((await internalHttp.handle(post('/personal/check', { bound: personalAdmission })))?.status).toBe(200);
    expect((await internalHttp.handle(post('/personal/check', { bound: admission })))?.status).toBe(200);

    hasPersonalRuntime = false;
    expect((await internalHttp.handle(post('/personal/admit', { target: { moduleId: 'm1' } })))?.status).toBe(200);
    hasPersonalRuntime = true;

    // Control admit / check (present + absent)
    expect((await internalHttp.handle(post('/control/admit', { target: { moduleId: 'm1' } })))?.status).toBe(200);
    expect((await internalHttp.handle(post('/control/check', { bound: personalAdmission })))?.status).toBe(200);
    hasControlAuthority = false;
    expect((await internalHttp.handle(post('/control/admit', { target: { moduleId: 'm1' } })))?.status).toBe(200);
    expect((await internalHttp.handle(post('/control/check', { bound: personalAdmission })))?.status).toBe(200);
    hasControlAuthority = true;

    // Media bind
    expect((await internalHttp.handle(post('/media/bind', { projectId: 'proj-1', source: admission })))?.status).toBe(200);

    // handlePlatformInternalRoutes: wrong secret for operator routes -> 403, unrelated route -> null
    const routeOpts = {
      internalSecret: SECRET,
      projectAuthorizationSource: () => ({ read: vi.fn(), check: vi.fn() }) as never,
      previewReadConfig: options.previewReadConfig,
      contentFetch: options.contentFetch,
      internalHttp: () => internalHttp,
    };
    const rNoSec = await handlePlatformInternalRoutes(
      new Request(`https://platform.internal${PLATFORM_INTERNAL_PREFIX}/content/rebuild-manifests`, { method: 'POST' }),
      routeOpts,
    );
    expect(rNoSec?.status).toBe(403);

    const rNoSecMig = await handlePlatformInternalRoutes(
      new Request(`https://platform.internal${PLATFORM_INTERNAL_PREFIX}/operator/migrate`, { method: 'POST' }),
      routeOpts,
    );
    expect(rNoSecMig?.status).toBe(403);

    const rNoSecSys = await handlePlatformInternalRoutes(
      new Request(`https://platform.internal${PLATFORM_INTERNAL_PREFIX}/operator/system-pages`, { method: 'POST' }),
      routeOpts,
    );
    expect(rNoSecSys?.status).toBe(403);

    const rNull = await handlePlatformInternalRoutes(new Request('https://platform.internal/public-page'), routeOpts);
    expect(rNull).toBeNull();

    const rInternal = await handlePlatformInternalRoutes(post('/content/bind', { target: { moduleId: 'm1' } }), routeOpts);
    expect(rInternal?.status).toBe(200);
  });
});

describe('apiWiringConfig', () => {
  it('resolves internal secret, photographers, and identity issuer settings', () => {
    expect(apiInternalSecretOf({ IDENTITY_INTERNAL_SECRET: 'sec' })).toBe('sec');
    expect(apiInternalSecretOf({})).toBeUndefined();

    // Photographers: HTTP, Cloudflare REST, Browser binding, null
    expect(apiPhotographerOf({ SCREENSHOT_SERVICE_URL: 'https://shot.test', SCREENSHOT_SERVICE_TOKEN: 'tok' })).not.toBeNull();
    expect(apiPhotographerOf({ CLOUDFLARE_API_TOKEN: 'cf-tok', CLOUDFLARE_ACCOUNT_ID: 'cf-acc' })).not.toBeNull();
    expect(apiPhotographerOf({ BROWSER: {} as IBrowserBinding })).not.toBeNull();
    expect(apiPhotographerOf({})).toBeNull();

    // Identity issuer validation
    expect(apiIdentitySettingsOf({})).toEqual({ issuer: null });
    expect(apiIdentitySettingsOf({ IDENTITY_ISSUER: 'https://auth.mosetta.org' })).toEqual({ issuer: 'https://auth.mosetta.org' });
    expect(apiIdentitySettingsOf({ IDENTITY_ISSUER: 'http://localhost:8787' })).toEqual({ issuer: null });
    expect(apiIdentitySettingsOf({ IDENTITY_ISSUER: 'http://localhost:8787' }, { allowHttpLocal: true })).toEqual({ issuer: 'http://localhost:8787' });
    expect(apiIdentitySettingsOf({ IDENTITY_ISSUER: 'https://user:pass@auth.mosetta.org' })).toEqual({ issuer: null });
    expect(apiIdentitySettingsOf({ IDENTITY_ISSUER: 'https://auth.mosetta.org?x=1' })).toEqual({ issuer: null });
    expect(apiIdentitySettingsOf({ IDENTITY_ISSUER: 'not a url' })).toEqual({ issuer: null });
  });

  it('withholds served palette maps even when a local palette shares the same publisher', async () => {
    const targets = JSON.stringify({
      platform: { providers: [pubS3Provider, privCodeProvider] },
      palettes: { providers: [
        { ...pubS3Provider, connector: { ...pubS3Provider.connector, prefix: '{subdomain}/pub/' } },
        { ...privCodeProvider, connector: { ...privCodeProvider.connector, prefix: '{subdomain}/priv/' } },
      ] },
    });
    const project = {
      ...sampleProject,
      palettes: ['@demo/lib', '@demo/lib-local'],
      paletteOwners: { '@demo/lib': 'publisher', '@demo/lib-local': 'publisher' },
      servedPalettes: ['@demo/lib'],
    };
    const byId = vi.spyOn(SqlRegistry.prototype, 'byId').mockResolvedValue(project);
    const storeFetch = vi.fn<typeof fetch>((input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return Promise.resolve(url.pathname.includes('/publisher/priv/') ? Response.json({ version: 3 }) : new Response(null, { status: 404 }));
    });
    const token = 'test-only-map-access-credential';
    const read = (artifact: string) => {
      const url = new URL('https://api.test/v1/internal/source-map');
      url.search = new URLSearchParams({ projectId: project.id, artifact }).toString();
      return handleApiSourceMap(new Request(url, { headers: { authorization: 'Bearer ' + token } }), {
        database: {} as ISqlDatabase,
        providers: record => apiAuthorizationProvidersOf([], targets, undefined, record),
        storeFetch,
      }, token);
    };
    try {
      expect((await read('@demo/lib@1.0.0/card/card.ssr.mjs.map')).status).toBe(404);
      expect((await read('drafts/@demo/lib/main-v2/card/card.ssr.mjs.map')).status).toBe(404);
      expect(storeFetch).not.toHaveBeenCalled();
      expect((await read('@demo/lib-local@1.0.0/card/card.ssr.mjs.map')).status).toBe(200);
      byId.mockResolvedValue({ ...project, servedPalettes: [] });
      expect((await read('@demo/lib@1.0.0/card/card.ssr.mjs.map')).status).toBe(200);
    } finally {
      byId.mockRestore();
    }
  });

  it('builds authorization providers, portableApiConfigOf, migration target, and CodeIo config', async () => {
    const publishTargets = JSON.stringify({
      platform: { providers: [pubS3Provider, privCodeProvider] },
      palettes: {
        providers: [
          { ...pubS3Provider, connector: { ...pubS3Provider.connector, prefix: '{subdomain}/pub/' } },
          { ...privCodeProvider, connector: { ...privCodeProvider.connector, prefix: '{subdomain}/priv/' } },
        ],
      },
    });

    const providers = apiAuthorizationProvidersOf([pubCodeProvider], publishTargets, 'https://platform.cdn/', sampleProject);
    expect(providers.some((p) => p.name === 'platform')).toBe(true);
    expect(providers.some((p) => p.source === 'owner-a')).toBe(true);
    expect(providers.some((p) => p.source === 'alpha')).toBe(true);

    // Empty providers throws ProjectConfigError
    expect(() => portableApiConfigOf({}, {
      project: { ...sampleProjectConfig, providers: [] },
      registryDb: null,
    })).toThrow(ProjectConfigError);

    const fakeDb = {} as ISqlDatabase;
    const env: IPortableApiEnv = {
      PUBLISH_TARGETS: publishTargets,
      CABINET_PROJECT: 'cab-1',
      OPERATOR_PERMISSION: 'platform.operate',
      IDENTITY_ISSUER: 'https://auth.mosetta.test',
      PROJECTS_DOMAIN: 'sites.mosetta.test',
      PLATFORM_CODE: 'https://platform.cdn/',
      API_NAMESPACE: '@mosetta/api-custom',
    };
    const cfg = portableApiConfigOf(env, { project: sampleProjectConfig, registryDb: fakeDb });
    expect(cfg.namespace).toBe('@mosetta/api-custom');
    expect(cfg.registry).toBe(DEFAULT_API_NPM_REGISTRY);
    expect(cfg.palettes).not.toBeNull();
    expect(cfg.sites?.projectsDomain).toBe('sites.mosetta.test');
    expect(cfg.project.providers.every((p) => p.intent === 'read')).toBe(true);

    // Migration target
    expect(portableApiMigrationTargetOf({}, null)).toBeNull();
    const open = vi.fn();
    const mig = portableApiMigrationTargetOf(env, open);
    expect(mig?.cabinetProjectId).toBe('cab-1');

    // CodeIo config: missing db/cabinet -> INVALID_CONFIG
    const verifier = {} as AccessPassVerifier;
    expect(() => portableApiCodeIoConfigOf({
      env,
      database: null,
      configured: cfg,
      rawProjectProviders: sampleProjectConfig.providers,
      verifier,
      ttlMs: 1000,
    })).toThrow(IdentityError);

    // CodeIo config with origin mode
    const originIo = portableApiCodeIoConfigOf({
      env: { ...env, ROOT_SOURCE_MODE: 'origin' },
      database: fakeDb,
      configured: cfg,
      rawProjectProviders: sampleProjectConfig.providers,
      verifier,
      ttlMs: 1000,
    });
    expect(originIo.target({ ...sampleProject, ready: false }, 'platform')).toBeNull();
    expect(originIo.target({ ...sampleProject, id: 'cab-1' }, 'platform')).not.toBeNull();
    expect(originIo.target(sampleProject, 'palettes/brand-a')).not.toBeNull();
    expect(originIo.target(sampleProject, 'platform')).toBeNull();

    // CodeIo config without deployment or origin -> fallback denies
    const fallbackIo = portableApiCodeIoConfigOf({
      env,
      database: fakeDb,
      configured: cfg,
      rawProjectProviders: sampleProjectConfig.providers,
      verifier,
      ttlMs: 1000,
    });
    expect(await fallbackIo.sources.bind({} as never, 'platform')).toBeNull();
    await expect(fallbackIo.sources.check({} as never)).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // CodeIo config with ROOT_SOURCE_DEPLOYMENT
    const compiledIo = portableApiCodeIoConfigOf({
      env: { ...env, ROOT_SOURCE_DEPLOYMENT: { deploymentId: 'dep-1', revision: 1 } as never },
      database: fakeDb,
      configured: cfg,
      rawProjectProviders: sampleProjectConfig.providers,
      verifier,
      ttlMs: 1000,
    });
    expect(compiledIo.cabinetProjectId).toBe('cab-1');
  });
});

describe('platformWiringProject', () => {
  it('derives repositoryReachOf, projectConfigFor, and movedAddress', async () => {
    expect(repositoryReachOf({ githubApp: null, githubInstallations: null, cabinetOrigin: null })).toBeNull();
    const reach = repositoryReachOf({
      githubApp: { appId: '1', privateKey: 'k' },
      githubInstallations: { list: vi.fn().mockResolvedValue([]) } as never,
      cabinetOrigin: 'https://platform.mosetta.test',
    });
    expect(reach?.connect('/back')).toBe('https://platform.mosetta.test/__mosetta__/github/connect?return=%2Fback');
    expect(reach?.add('/add')).toBe('https://platform.mosetta.test/__mosetta__/github/add?return=%2Fadd');
    expect(await reach?.mine({ id: 'u1', via: 'github', login: 'alice' })).toEqual([]);

    const registry = {
      roleState: vi.fn().mockResolvedValue(null),
      members: vi.fn().mockResolvedValue([]),
      scopes: vi.fn().mockResolvedValue([]),
      changeRoles: vi.fn().mockResolvedValue({ ok: true }),
      setDisabledDistributions: vi.fn().mockResolvedValue(undefined),
      attachPalette: vi.fn().mockResolvedValue(true),
      attachServed: vi.fn().mockResolvedValue(undefined),
      detachServed: vi.fn().mockResolvedValue(undefined),
      domains: {
        list: vi.fn().mockResolvedValue([]),
        byId: vi.fn().mockResolvedValue(null),
        add: vi.fn().mockResolvedValue({ id: 'd1' }),
        markVerified: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn().mockResolvedValue(undefined),
      },
      externalTileHosts: {
        list: vi.fn().mockResolvedValue([]),
        add: vi.fn().mockResolvedValue({ id: 'h1' }),
        update: vi.fn().mockResolvedValue({ id: 'h1' }),
        remove: vi.fn().mockResolvedValue(undefined),
      },
    } as unknown as IProjectRegistry;

    const platformCfg: IPortablePlatformConfig = {
      registry,
      storeTemplate: [pubCodeProvider],
      projectsDomain: 'sites.mosetta.test',
      platformDomain: 'mosetta.test',
      cabinetOrigin: 'https://platform.mosetta.test',
      sessionSecret: 'sec',
      authOrigin: 'https://auth.mosetta.test',
      editPages: null,
      loader: {} as IPortablePlatformConfig['loader'],
      translator: {} as IPortablePlatformConfig['translator'],
      publicActions: true,
      secrets: null,
      githubApp: null,
      githubInstallations: null,
      invalidatePublicProject: vi.fn(),
    };

    const projCfg = projectConfigFor(platformCfg, sampleProject, 'alpha.sites.mosetta.test', {} as never, { scheme: 'http' });
    expect(projCfg.publicOrigin).toBe('http://alpha.sites.mosetta.test');
    expect(projCfg.domains?.cnameTarget).toBe('sites.mosetta.test');
    expect(projCfg.domains?.disallowedSuffixes).toEqual(['sites.mosetta.test', 'mosetta.test']);
    await projCfg.domains?.list();
    await projCfg.domains?.byId('d1');
    await projCfg.domains?.add('example.com');
    await projCfg.domains?.markVerified('d1');
    await projCfg.domains?.remove('d1');
    projCfg.domains?.invalidate?.('example.com');
    await projCfg.members?.state();
    await projCfg.members?.members();
    await projCfg.members?.scopes();
    await projCfg.scopes?.state();
    await projCfg.scopes?.scopes();
    await projCfg.palettes?.set(['dist-1']);
    await projCfg.externalTileHosts?.list();
    await projCfg.externalTileHosts?.add({} as never);
    await projCfg.externalTileHosts?.update('h1', {});
    await projCfg.externalTileHosts?.remove('h1');
    await projCfg.composition?.attach({ brand: 'b', publisher: 'p' });
    await projCfg.composition?.detach('b');

    expect(movedAddress(new URL('https://alpha.mosetta.test/p?q=1'), 'sites.mosetta.test', null)).toBeNull();
    expect(movedAddress(new URL('https://other.example.com/p'), 'sites.mosetta.test', 'mosetta.test')).toBeNull();
    expect(movedAddress(new URL('https://alpha.mosetta.test/p?q=1'), 'sites.mosetta.test', 'mosetta.test', 'https')).toEqual({
      subdomain: 'alpha',
      location: 'https://alpha.sites.mosetta.test/p?q=1',
    });
  });
});

describe('apiWiringReach and apiWiringHost', () => {
  it('assertOkForwardResponse maps 401/403/503 and passes 200', async () => {
    const ok = await assertOkForwardResponse(new Response('ok', { status: 200 }));
    expect(ok.status).toBe(200);
    await expect(assertOkForwardResponse(new Response('no', { status: 401 }))).rejects.toMatchObject({ code: 'INVALID_PASS' });
    await expect(assertOkForwardResponse(new Response('no', { status: 403 }))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(assertOkForwardResponse(new Response('no', { status: 503 }))).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
  });

  it('treats retired system routes like other routes and retains identity errors and project isolation', async () => {
    const disabled = { error: { code: 'TELEMETRY_UNAVAILABLE' } };
    const fetch = vi.fn(() => Promise.resolve(Response.json(disabled, { status: 503 })));
    const sites = {
      projectsDomain: 'sites.mosetta.test', platformCode: 'https://cdn.test/',
      registry: {} as IProjectRegistry, platform: { fetch }, browser: null,
    };
    const identity = {
      person: () => Promise.resolve({ id: 'u1', via: 'github', login: 'alice' }),
      forward: (request: Request, send: (r: Request) => Promise<Response>) => send(request),
      hasSiteAccess: (_registry: unknown, _person: unknown, subdomain: string) => Promise.resolve(subdomain === 'alpha'),
    } as unknown as IApiIdentity;
    const reach = createApiSiteReach(sites, () => Promise.resolve(null), new Request('https://api.test/mcp'), identity);
    const query = () => new Request('https://alpha.sites.mosetta.test/__mosetta__/telemetry/query', { method: 'POST' });
    await expect(reach.fetch(query())).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    fetch.mockResolvedValueOnce(Response.json({ error: { code: 'IDENTITY_UNAVAILABLE' } }, { status: 503 }));
    await expect(reach.fetch(query())).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    fetch.mockResolvedValueOnce(Response.json(disabled, { status: 403 }));
    await expect(reach.fetch(query())).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(reach.fetch(new Request('https://alpha.sites.mosetta.test/__mosetta__/telemetry/not-a-door'))).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    await expect(reach.fetch(new Request('https://beta.sites.mosetta.test/__mosetta__/telemetry/dashboards', { method: 'POST' }))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('createApiSiteReach enforces subdomain auth, caches checks, forwards client IP, and logs warnings on errors', async () => {
    const platformFetch = vi.fn().mockResolvedValue(new Response('site-ok', { status: 200 }));
    const sites = {
      projectsDomain: 'sites.mosetta.test',
      platformCode: 'https://cdn.test/',
      registry: {} as IProjectRegistry,
      platform: { fetch: platformFetch },
      browser: null,
    };
    const hasSiteAccess = vi.fn().mockImplementation((_reg, _person, sub: string) => Promise.resolve(sub === 'alpha'));
    const identity = {
      person: vi.fn().mockResolvedValue({ id: 'u1', via: 'github', login: 'alice' }),
      sites: vi.fn().mockResolvedValue([{ project: sampleProject, role: 'owner' }]),
      forward: vi.fn().mockImplementation((req: Request, fn: (r: Request) => Promise<Response>) => fn(req)),
      hasSiteAccess,
    } as unknown as IApiIdentity;

    const req = new Request('https://api.test/mcp', { headers: { 'cf-connecting-ip': '1.2.3.4' } });
    const reach = createApiSiteReach(sites, () => Promise.resolve('mod-src'), req, identity);

    expect(await reach.contentModule()).toBe('mod-src');
    expect(await reach.sitesOf({ id: 'u1' })).toHaveLength(1);

    // Allowed site (called twice -> cached)
    const r1 = await reach.fetch(new Request('https://alpha.sites.mosetta.test/page'));
    expect(r1.status).toBe(200);
    expect(platformFetch.mock.calls[0][0].headers.get('cf-connecting-ip')).toBe('1.2.3.4');
    await reach.fetch(new Request('https://alpha.sites.mosetta.test/page2'));
    expect(hasSiteAccess).toHaveBeenCalledOnce();

    // Denied site / nested subdomain / wrong scheme
    await expect(reach.fetch(new Request('https://beta.sites.mosetta.test/page'))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(reach.fetch(new Request('https://a.b.sites.mosetta.test/page'))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(reach.fetch(new Request('http://alpha.sites.mosetta.test/page'))).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Fallback without hasSiteAccess (uses identity.sites) + error in sitesOf
    const fallbackIdentity = {
      person: vi.fn().mockResolvedValue({ id: 'u1', via: 'github', login: 'alice' }),
      sites: vi.fn().mockResolvedValue([{ project: sampleProject, role: 'owner' }]),
      forward: vi.fn().mockImplementation((r: Request, fn: (x: Request) => Promise<Response>) => fn(r)),
    } as unknown as IApiIdentity;
    const reach2 = createApiSiteReach(sites, () => Promise.resolve(null), req, fallbackIdentity, { clientIp: () => '9.9.9.9', clientIpHeader: 'x-real-ip' });
    const r2 = await reach2.fetch(new Request('https://alpha.sites.mosetta.test/'));
    expect(r2.status).toBe(200);

    const errIdentity = {
      ...fallbackIdentity,
      sites: vi.fn().mockRejectedValue(new IdentityError('IDENTITY_UNAVAILABLE')),
    } as unknown as IApiIdentity;
    const reachErr = createApiSiteReach(sites, () => Promise.resolve(null), req, errIdentity);
    await expect(reachErr.sitesOf({ id: 'u1' })).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
  });

  it('createApiReady, createApiHost, and createApiCodeReach wire targets, forgeCache, lookLink, and api forwarding', async () => {
    const platformFetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ url: 'https://preview.test/link' }))
      .mockResolvedValueOnce(new Response('err', { status: 500 }));
    const registry = {
      byId: vi.fn().mockResolvedValue({ ...sampleProject, id: 'cab-1' }),
      bySubdomain: vi.fn().mockResolvedValue(sampleProject),
      byNamespace: vi.fn().mockResolvedValue(null),
      palette: vi.fn().mockResolvedValue({ projectId: sampleProject.id, brand: 'brand-a' }),
    } as unknown as IProjectRegistry;

    const configured = portableApiConfigOf({
      PUBLISH_TARGETS: JSON.stringify({
        platform: { providers: [pubS3Provider, privCodeProvider] },
        palettes: {
          providers: [
            { ...pubS3Provider, connector: { ...pubS3Provider.connector, prefix: '{subdomain}/pub/' } },
            { ...privCodeProvider, connector: { ...privCodeProvider.connector, prefix: '{subdomain}/priv/' } },
          ],
        },
      }),
      CABINET_PROJECT: 'cab-1',
      OPERATOR_PERMISSION: 'platform.operate',
      PROJECTS_DOMAIN: 'sites.mosetta.test',
      PLATFORM_CODE: 'https://cdn.test/',
      PLATFORM: { fetch: platformFetch },
    }, {
      project: sampleProjectConfig,
      registryDb: null,
    });
    const catalogueReads: string[] = [];
    const storeFetch: typeof fetch = (input) => {
      catalogueReads.push(new Request(input).url);
      return Promise.resolve(new Response(null, { status: 404 }));
    };
    const configuredWithReg = {
      ...configured,
      storeFetch,
      projectRegistry: registry,
      palettes: {
        template: [
          { ...pubS3Provider, connector: { ...pubS3Provider.connector, prefix: '{subdomain}/pub/' } },
          { ...privCodeProvider, connector: { ...privCodeProvider.connector, prefix: '{subdomain}/priv/' } },
        ],
        registry,
        permissions: vi.fn().mockResolvedValue([]),
      },
      sites: { projectsDomain: 'sites.mosetta.test', platformCode: 'https://cdn.test/', registry, platform: { fetch: platformFetch }, browser: null },
      builder: { version: '1.0.0', coordinator: vi.fn() },
    };

    const codeIoFactory = vi.fn().mockReturnValue({});
    const ready = createApiReady(configuredWithReg, codeIoFactory, (base) => () => Promise.resolve(`${base}editor.js`));
    expect(await ready.editorContent?.()).toBe('https://cdn.test/editor.js');
    ready.codeIo();
    ready.codeIo();
    expect(codeIoFactory).toHaveBeenCalledOnce();

    const identity = {
      person: vi.fn().mockResolvedValue({ id: 'u1', via: 'github', login: 'alice' }),
      sites: vi.fn().mockResolvedValue([{ project: sampleProject, role: 'owner' }]),
      caller: vi.fn().mockResolvedValue({
        current: { projectId: 'cab-1', scopeIds: ['*'], may: [{ projectId: 'cab-1', permission: 'platform.operate', scopeId: '*' }] },
      }),
      forward: vi.fn().mockImplementation((r: Request, fn: (x: Request) => Promise<Response>) => fn(r)),
    } as unknown as IApiIdentity;

    const host = createApiHost(ready, undefined, identity);
    expect(host.forge?.cache).toBeDefined();

    // paletteTarget resolves
    const pt = await host.paletteTarget?.('brand-a');
    expect(pt?.name).toBe('palettes/brand-a');

    // Both the template and the build must use the host's store transport.
    await host.templateOf?.('brand-a');
    expect(catalogueReads.sort()).toEqual(['https://cdn.test/deps/index.json', 'https://cdn.test/index.json']);
    catalogueReads.length = 0;
    if (!pt) throw new Error('Expected a palette target');
    await host.releasedOf?.(pt);
    expect(catalogueReads.map((url) => new URL(url).hostname).sort()).toEqual(['cdn.test', 'cdn.test', 's3.test', 's3.test']);

    // lookLink succeeds then returns null on non-ok
    const req = new Request('https://api.test/mcp', { headers: { 'cf-connecting-ip': '1.2.3.4' } });
    expect(await host.lookLink?.('brand-a', 'ovr-1', req)).toBe('https://preview.test/link');
    expect(await host.lookLink?.('brand-a', 'ovr-1', req)).toBeNull();

    // build with unknown target -> FORBIDDEN
    await expect(host.build?.('nonexistent', {} as never, 'code.edit')).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // createApiCodeReach
    const siteReach = createApiSiteReach(configuredWithReg.sites, () => Promise.resolve(null), req, identity);
    const codeReach = createApiCodeReach(ready, configuredWithReg.sites, siteReach, undefined, identity, 'https://api.mosetta.test');
    expect(codeReach.registry).toBe(DEFAULT_API_NPM_REGISTRY);
    expect(await codeReach.sitesOf({ id: 'u1' })).toHaveLength(1);
  });
});
