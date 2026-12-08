import { CONTENT_COMMAND_PATH } from '@mosetta/content';
import { TelemetryQueryError } from '@mosetta/telemetry/query';
import type { ITelemetryReader } from '@mosetta/telemetry/remote';
import type { IStoreConnector } from '@mosetta/stores';
import type { IProjectRecord, IProjectRegistry, ISqlDatabase } from '@mosetta/tenancy';
import { describe, expect, it, vi } from 'vitest';
import { handleHostTelemetry } from '../src/host/hostTelemetryHandler';
import {
  TELEMETRY_BEACON_PATH,
  TELEMETRY_PATH,
  hasSyncedProjectSchema,
  hostTelemetryOf,
  loadProjectTelemetryCatalog,
  startHostRequestTrace,
  syncProjectTelemetrySchema,
} from '../src/host/hostTelemetry';
import {
  PlatformConfigError,
  defaultServicesOf,
  invalidatePublicProjectRecord,
  parseStoreTemplate,
  platformAddressListOf,
  platformInternalSecretOf,
  platformPreviewKeyOf,
  platformSourcePoliciesOf,
  portablePlatformConfigOf,
  publicRegistryFor,
} from '../src/wiring/platformWiringConfig';
import type { IPortablePlatformConfig } from '../src/wiring/platformWiringConfig';
import { isPlatformSite, servePlatformProject } from '../src/wiring/platformWiringServe';
import type { IPlatformServeOptions } from '../src/wiring/platformWiringServe';
import { PlatformRunnerPool } from '../src/wiring/platformWiringInternal';
import {
  HostRunnerCache,
  apiOriginOf,
  handleHostCallerOutbound,
  hostSecretsOf,
  identityAccountUrlOf,
  portableHostConfigOf,
  projectAddressListOf,
  serveStandaloneHost,
  subdomainOf,
  withApiInternalSecret,
} from '../src/wiring/hostWiring';
import { ProjectConfigError } from '../src/host/hostConfigTypes';
import type { IHostConfig } from '../src/host/hostConfigTypes';
import { INTERNAL_SECRET_HEADER } from '../src/internal/internalAuth';

const SEAL_KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => (i * 11 + 3) % 256)));

const sampleProject: IProjectRecord = {
  id: 'proj-t1',
  subdomain: 'alpha',
  status: 'active',
  mode: 'shared',
  storage: { bucket: null, prefix: 'sites/alpha' },
  createdAt: '2026-01-01T00:00:00.000Z',
  publicOrigin: null,
  namespace: 'ns-alpha',
  disabledDistributions: [],
  ready: true,
};

describe('hostTelemetryHandler and hostTelemetry', () => {
  it('handles query, pipeline, aggregate, schema, tail, emit, and error responses', async () => {
    // No reader -> 503
    const noReader = await handleHostTelemetry(new Request(`https://site.test${TELEMETRY_PATH}/query`), 'p1', null);
    expect(noReader.status).toBe(503);

    const reader: ITelemetryReader = {
      query: vi.fn().mockResolvedValue({ events: [], total: 0 }),
      pipeline: vi.fn().mockResolvedValue({ stages: [] }),
      aggregate: vi.fn().mockResolvedValue({ buckets: [] }),
      syncSchema: vi.fn().mockResolvedValue(undefined),
    };

    // Query with all filter params + attr filters (>8 capped) + invalid attr key skipped
    const qs = new URLSearchParams({
      limit: '50',
      offset: '10',
      from: '2026-01-01T00:00:00Z',
      to: '2026-01-02T00:00:00Z',
      q: 'level:error',
      traceId: 'tr-1',
      route: '/home',
      name: 'click',
      stage: 'edge',
      kind: 'event',
      level: 'info',
      tileName: 'hero',
      errorFingerprint: 'fp-1',
      search: 'boom',
      'attr.bad key': 'ignored',
    });
    for (let i = 0; i < 10; i++) qs.set(`attr.k${i}`, `v${i}`);
    const qRes = await handleHostTelemetry(new Request(`https://site.test${TELEMETRY_PATH}/query?${qs}`), 'p-tel-1', reader);
    expect(qRes.status).toBe(200);
    expect(reader.query).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p-tel-1', limit: 50, offset: 10 }));

    // Pipeline & aggregate & schema & 404 & 405
    expect((await handleHostTelemetry(new Request(`https://site.test${TELEMETRY_PATH}/pipeline?from=a&to=b&q=c&route=/`), 'p-tel-1', reader)).status).toBe(200);
    expect((await handleHostTelemetry(new Request(`https://site.test${TELEMETRY_PATH}/aggregate?from=a&to=b&q=c`), 'p-tel-1', reader)).status).toBe(200);
    expect((await handleHostTelemetry(new Request(`https://site.test${TELEMETRY_PATH}/schema`), 'p-tel-1', reader)).status).toBe(200);
    expect((await handleHostTelemetry(new Request(`https://site.test${TELEMETRY_PATH}/unknown`), 'p-tel-1', reader)).status).toBe(404);
    expect((await handleHostTelemetry(new Request(`https://site.test${TELEMETRY_PATH}/query`, { method: 'POST' }), 'p-tel-1', reader)).status).toBe(405);

    // Tail unsupported -> 501; supported -> 200
    expect((await handleHostTelemetry(new Request(`https://site.test${TELEMETRY_PATH}/tail`), 'p-tel-1', reader)).status).toBe(501);
    const tailReader: ITelemetryReader = {
      ...reader,
      tail: vi.fn().mockResolvedValue(new Response('data: ok\n\n', { status: 200 })),
    };
    expect((await handleHostTelemetry(new Request(`https://site.test${TELEMETRY_PATH}/tail?q=x`), 'p-tel-1', tailReader)).status).toBe(200);

    // Emit: GET -> 405, no sink -> 503, bad JSON -> 400, missing name -> 400, valid -> 202
    expect((await handleHostTelemetry(new Request(`https://site.test${TELEMETRY_PATH}/emit`), 'p-tel-1', reader)).status).toBe(405);
    expect((await handleHostTelemetry(new Request(`https://site.test${TELEMETRY_PATH}/emit`, { method: 'POST', body: '{}' }), 'p-tel-1', reader)).status).toBe(503);

    const sink = { emit: vi.fn(), flush: vi.fn().mockResolvedValue(undefined) };
    expect((await handleHostTelemetry(new Request(`https://site.test${TELEMETRY_PATH}/emit`, { method: 'POST', body: '{bad' }), 'p-tel-1', reader, { sink })).status).toBe(400);
    expect((await handleHostTelemetry(new Request(`https://site.test${TELEMETRY_PATH}/emit`, { method: 'POST', body: JSON.stringify({}) }), 'p-tel-1', reader, { sink })).status).toBe(400);
    const emitOk = await handleHostTelemetry(
      new Request(`https://site.test${TELEMETRY_PATH}/emit`, {
        method: 'POST',
        body: JSON.stringify({ name: 'ui.click', attrs: { button: 'save' }, route: '/app', tileBrand: 'b', tileName: 't' }),
      }),
      'p-tel-1',
      reader,
      { sink },
    );
    expect(emitOk.status).toBe(202);
    expect(sink.emit).toHaveBeenCalledOnce();
    expect(sink.flush).toHaveBeenCalledOnce();

    // Error mapping: TelemetryQueryError -> 400, generic Error -> 502
    const badQueryReader: ITelemetryReader = {
      ...reader,
      query: vi.fn().mockRejectedValue(new TelemetryQueryError('bad syntax', 4)),
      pipeline: vi.fn().mockRejectedValue(new Error('backend down')),
    };
    expect((await handleHostTelemetry(new Request(`https://site.test${TELEMETRY_PATH}/query`), 'p-tel-1', badQueryReader)).status).toBe(400);
    expect((await handleHostTelemetry(new Request(`https://site.test${TELEMETRY_PATH}/pipeline`), 'p-tel-1', badQueryReader)).status).toBe(502);
  });

  it('covers hostTelemetryOf, loadProjectTelemetryCatalog, syncProjectTelemetrySchema, and startHostRequestTrace', async () => {
    expect(hostTelemetryOf({})).toBeNull();
    const h1 = hostTelemetryOf({ TELEMETRY_INGEST_URL: 'https://ingest.test', TELEMETRY_INGEST_SECRET: 'sec-1' });
    const h2 = hostTelemetryOf({
      TELEMETRY_INGEST_URL: 'https://ingest.test',
      TELEMETRY_INGEST_SECRET: 'sec-1',
      TELEMETRY_BROWSER_INGEST_URL: 'https://browser.test/t',
    });
    expect(h1?.browserIngestUrl).toBe(TELEMETRY_BEACON_PATH);
    expect(h2?.browserIngestUrl).toBe('https://browser.test/t');
    expect(h1?.sink).toBe(h2?.sink);

    // loadProjectTelemetryCatalog with web + s3 providers and failing fetch (gracefully skipped)
    const providers: readonly IStoreConnector[] = [
      { name: 'p1', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://cdn.test/' } } as unknown as IStoreConnector,
      {
        name: 'p2',
        source: 'ext',
        store: 'public-code',
        intent: 'read',
        connector: { transport: 's3', endpoint: 'https://s3.test', bucket: 'b', prefix: 'p/', accessKeyId: 'a', secretAccessKey: 's', region: 'auto' },
      } as unknown as IStoreConnector,
    ];
    const failFetch = vi.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch;
    const cat1 = await loadProjectTelemetryCatalog('proj-cat-1', { providers, fetchImpl: failFetch });
    const cat2 = await loadProjectTelemetryCatalog('proj-cat-1', { providers, fetchImpl: failFetch });
    expect(cat2).toBe(cat1);

    // syncProjectTelemetrySchema
    const syncSchema = vi.fn().mockResolvedValue(undefined);
    await syncProjectTelemetrySchema('proj-sync-1', { query: vi.fn(), pipeline: vi.fn(), aggregate: vi.fn(), syncSchema });
    expect(hasSyncedProjectSchema('proj-sync-1')).toBe(true);

    // startHostRequestTrace: disabled vs enabled
    const baseCfg = {
      providers: [],
      providerOrigin: '',
      publicOrigin: 'https://site.test',
      projectId: 'proj-trace-1',
      clientIp: () => '1.2.3.4',
      telemetry: {
        sink: { emit: vi.fn(), flush: vi.fn().mockResolvedValue(undefined) },
        reader: { query: vi.fn(), pipeline: vi.fn(), aggregate: vi.fn(), syncSchema: vi.fn().mockResolvedValue(undefined) },
        browserIngestUrl: TELEMETRY_BEACON_PATH,
        tokenSecret: 'secret-key-for-signing',
      },
    } as unknown as IHostConfig;

    const disabled = await startHostRequestTrace(new Request('https://site.test/'), baseCfg, { enabled: false });
    expect(disabled.trace).toBeNull();
    disabled.finish(200);

    const waitUntil = vi.fn();
    const active = await startHostRequestTrace(
      new Request('https://site.test/page?a=1', { headers: { 'user-agent': 'Mozilla/5.0' } }),
      baseCfg,
      { enabled: true, waitUntil },
    );
    expect(active.trace).not.toBeNull();
    const clientCfg = await active.factoryTelemetry?.clientConfigFor?.({ route: '/page', pageId: 'home' });
    expect(clientCfg?.ingestUrl).toBe(TELEMETRY_BEACON_PATH);
    expect(clientCfg?.ingestToken).toBeTruthy();
    active.finish(200);
    expect(waitUntil).toHaveBeenCalled();
  });
});

describe('platformWiringConfig and platformWiringServe', () => {
  it('parses store templates, default services, public registry cache, and portablePlatformConfigOf', async () => {
    expect(platformAddressListOf({ ALLOWED_IPS: '1.2.3.4' })).toBe('1.2.3.4');
    expect(platformInternalSecretOf({ IDENTITY_INTERNAL_SECRET: 'sec' })).toBe('sec');
    expect(platformPreviewKeyOf({ PROJECTS_SESSION_SECRET: 'psec' })).toBe('psec');
    expect(platformSourcePoliciesOf({})).toBeUndefined();

    expect(() => parseStoreTemplate('{bad')).toThrow(PlatformConfigError);
    expect(() => parseStoreTemplate('[]')).toThrow(PlatformConfigError);
    expect(parseStoreTemplate('[{"store":"content"}]')).toEqual([{ store: 'content' }]);

    expect(defaultServicesOf(undefined)).toEqual([]);
    expect(() => defaultServicesOf('{bad')).toThrow(PlatformConfigError);
    expect(() => defaultServicesOf('[{"publisher":"ftp://bad","brand":"ok"}]')).toThrow(PlatformConfigError);
    expect(defaultServicesOf('[{"publisher":"https://svc.mosetta.test","brand":"@mosetta/blog"}]')).toEqual([
      { publisher: 'https://svc.mosetta.test', brand: '@mosetta/blog' },
    ]);

    // Missing registryDb / PROJECTS_DOMAIN throws PlatformConfigError
    expect(() => portablePlatformConfigOf({}, { registryDb: null })).toThrow(PlatformConfigError);
    const fakeSql = {
      prepare: () => ({
        bind: () => ({ first: () => Promise.resolve(null), all: () => Promise.resolve(({ results: [] })), run: () => Promise.resolve(({ meta: { changes: 0 } })) }),
        first: () => Promise.resolve(null),
        all: () => Promise.resolve(({ results: [] })),
        run: () => Promise.resolve(({ meta: { changes: 0 } })),
      }),
      batch: () => Promise.resolve([]),
    } as unknown as ISqlDatabase;
    expect(() => portablePlatformConfigOf({}, { registryDb: fakeSql })).toThrow(PlatformConfigError);

    const cacheBinding = {};
    const onInvalidated = vi.fn();
    const cfg = portablePlatformConfigOf(
      {
        PROJECTS_DOMAIN: 'sites.mosetta.test',
        PLATFORM_DOMAIN: 'mosetta.test',
        PLATFORM_PROVIDERS: '[{"store":"content"}]',
        EDIT_PAGES: 'home, about',
        GITHUB_APP_ID: '123',
        GITHUB_APP_PRIVATE_KEY: 'pem',
        IDENTITY_ISSUER: 'https://auth.mosetta.test',
      },
      { registryDb: fakeSql, cacheBinding, cacheScopeKey: 'scope1', onPublicProjectInvalidated: onInvalidated },
    );
    expect(cfg.projectsDomain).toBe('sites.mosetta.test');
    expect(cfg.cabinetOrigin).toBe('https://mosetta.test');
    expect(cfg.editPages).toEqual(['home', 'about']);
    expect(cfg.githubApp).toEqual({ appId: '123', privateKey: 'pem' });
    cfg.invalidatePublicProject?.('alpha');
    expect(onInvalidated).toHaveBeenCalledWith('alpha');

    // publicRegistryFor + invalidatePublicProjectRecord
    const pubRegNoCache = publicRegistryFor(fakeSql, null);
    expect(await pubRegNoCache.bySubdomain('missing')).toBeNull();
    const pubReg = publicRegistryFor(fakeSql, cacheBinding, 's1');
    expect(await pubReg.bySubdomain('missing')).toBeNull();
    expect(await pubReg.byCustomDomain('example.com')).toBeNull();
    invalidatePublicProjectRecord(null, 'alpha');
    invalidatePublicProjectRecord(cacheBinding, 'alpha', 's1');
    invalidatePublicProjectRecord(cacheBinding, 'alpha');
  });

  it('covers isPlatformSite and servePlatformProject routing/error/redirect branches', async () => {
    const registry = {
      bySubdomain: vi.fn().mockImplementation((sub: string) => Promise.resolve().then(() => {
        if (sub === 'alpha') return sampleProject;
        if (sub === 'ded') return { ...sampleProject, id: 'p-ded', subdomain: 'ded', mode: 'dedicated' as const };
        if (sub === 'unready') return { ...sampleProject, id: 'p-unready', subdomain: 'unready', ready: false };
        return null;
      })),
      byCustomDomain: vi.fn().mockImplementation((host: string) => Promise.resolve((host === 'custom.example.com' ? sampleProject : null))),
    } as unknown as IProjectRegistry;

    expect(await isPlatformSite({ registry }, 'alpha.sites.mosetta.test', 'sites.mosetta.test')).toBe(true);
    expect(await isPlatformSite({ registry }, 'custom.example.com', 'sites.mosetta.test')).toBe(true);
    expect(await isPlatformSite({ registry }, 'unknown.example.com', 'sites.mosetta.test')).toBe(false);

    const platformCfg: IPortablePlatformConfig = {
      projectsDomain: 'sites.mosetta.test',
      platformDomain: 'mosetta.test',
      cabinetOrigin: 'https://mosetta.test',
      registry,
      githubInstallations: {} as IPortablePlatformConfig['githubInstallations'],
      secrets: null,
      storeTemplate: [{ name: 'c', store: 'content', intent: 'read-write', connector: { transport: 'web', url: 'https://cdn.test/{subdomain}/' } }],
      sessionSecret: null,
      authOrigin: null,
      editPages: [],
      loader: null,
      translator: null,
      githubApp: null,
      publicActions: null,
      api: null,
    };

    const baseOpts: IPlatformServeOptions = {
      internalSecret: 'sec',
      runnerPool: new PlatformRunnerPool(4),
      platformConfig: () => platformCfg,
      sourcePolicies: () => undefined,
      contentSourcePolicy: () => undefined,
      personalPlatformRuntime: () => null,
      controlAuthority: () => undefined,
      previewConfig: () => ({} as never),
      previewReadConfig: () => ({} as never),
      resourceReadConfig: () => ({} as never),
      contentFetch: () => fetch,
      contentFor: () => ({ handle: vi.fn() }),
      siteIconFor: () => ({ handle: vi.fn() }),
      projectMemoryFor: () => ({ fetch: vi.fn() }),
      mediaAvailable: () => Promise.resolve(false),
      createMediaFetch: () => () => Promise.resolve(new Response(null, { status: 404 })),
      createServiceCall: () => vi.fn(),
    };

    // identityDiscovery short-circuit
    const disc = await servePlatformProject(new Request('https://alpha.sites.mosetta.test/.well-known/openid'), {
      ...baseOpts,
      identityDiscovery: () => Response.json({ issuer: 'https://auth.test' }),
    });
    expect(disc.status).toBe(200);

    // PlatformConfigError -> 500
    const cfgErr = await servePlatformProject(new Request('https://alpha.sites.mosetta.test/'), {
      ...baseOpts,
      platformConfig: () => {
        throw new PlatformConfigError('bad config'); 
      },
    });
    expect(cfgErr.status).toBe(500);

    // Bare projectsDomain -> 302 redirect to cabinetOrigin
    const bare = await servePlatformProject(new Request('https://sites.mosetta.test/'), baseOpts);
    expect(bare.status).toBe(302);
    expect(bare.headers.get('location')).toBe('https://mosetta.test/');

    // Moved address (<sub.platformDomain> -> 301 to <sub.projectsDomain>)
    const moved = await servePlatformProject(new Request('https://alpha.mosetta.test/hello?x=1'), baseOpts);
    expect(moved.status).toBe(301);
    expect(moved.headers.get('location')).toBe('https://alpha.sites.mosetta.test/hello?x=1');

    // Unknown host -> 404
    expect((await servePlatformProject(new Request('https://unknown.example.com/'), baseOpts)).status).toBe(404);

    // Unready project -> 404
    expect((await servePlatformProject(new Request('https://unready.sites.mosetta.test/'), baseOpts)).status).toBe(404);

    // Dedicated project -> 404 without service, 501 with service
    expect((await servePlatformProject(new Request('https://ded.sites.mosetta.test/'), baseOpts)).status).toBe(404);
    expect((await servePlatformProject(new Request('https://ded.sites.mosetta.test/'), {
      ...baseOpts,
      service: { publisherProjectId: 'p-ded', admit: vi.fn() },
    })).status).toBe(501);

    // Service publisher mismatch -> 403
    expect((await servePlatformProject(new Request('https://alpha.sites.mosetta.test/'), {
      ...baseOpts,
      service: { publisherProjectId: 'other-id', admit: vi.fn() },
    })).status).toBe(403);

    // admitPreview false -> 403
    expect((await servePlatformProject(new Request('https://alpha.sites.mosetta.test/'), {
      ...baseOpts,
      admitPreview: () => Promise.resolve(false),
    })).status).toBe(403);

    // identity.handleBrowser short-circuit
    const browserRes = await servePlatformProject(new Request('https://alpha.sites.mosetta.test/'), {
      ...baseOpts,
      createIdentity: () => ({
        handleBrowser: () => Promise.resolve(new Response('login-redirect', { status: 302 })),
      } as never),
    });
    expect(browserRes.status).toBe(302);
  });
});

describe('hostWiring', () => {
  it('covers helpers, hostSecretsOf, portableHostConfigOf, HostRunnerCache, serveStandaloneHost, and handleHostCallerOutbound', async () => {
    expect(projectAddressListOf({ ALLOWED_IPS: '10.0.0.1' })).toBe('10.0.0.1');

    expect(identityAccountUrlOf({ IDENTITY_ISSUER: 'https://auth.mosetta.org' })).toBe('https://auth.mosetta.org/account');
    expect(identityAccountUrlOf({ IDENTITY_ISSUER: 'http://localhost:8787' })).toBe('http://localhost:8787/account');
    expect(identityAccountUrlOf({ IDENTITY_ISSUER: 'http://remote.test' })).toBeNull();
    expect(identityAccountUrlOf({ IDENTITY_ISSUER: 'https://auth.mosetta.org/sub' })).toBeNull();
    expect(identityAccountUrlOf({ IDENTITY_ISSUER: 'bad' })).toBeNull();

    expect(apiOriginOf({ platformDomain: 'mosetta.test', api: null })).toBeNull();
    expect(apiOriginOf({ platformDomain: 'mosetta.test', api: { fetch: vi.fn() }, apiOrigin: 'http://api.local:8787' })).toBe('http://api.local:8787');
    expect(apiOriginOf({ platformDomain: 'mosetta.test', api: { fetch: vi.fn() } }, 'http')).toBe('http://api.mosetta.test');

    expect(subdomainOf('alpha.sites.mosetta.test', 'sites.mosetta.test')).toBe('alpha');
    expect(subdomainOf('a.b.sites.mosetta.test', 'sites.mosetta.test')).toBeNull();
    expect(subdomainOf('other.test', 'sites.mosetta.test')).toBeNull();

    const origReq = new Request('https://api.test/v1/x');
    expect(withApiInternalSecret(origReq, undefined)).toBe(origReq);
    expect(withApiInternalSecret(origReq, 'sec').headers.get(INTERNAL_SECRET_HEADER)).toBe('sec');

    // hostSecretsOf
    expect(hostSecretsOf({})).toBeNull();
    expect(hostSecretsOf({ SECRETS_KEY: SEAL_KEY, PROVIDERS: '{bad' })).toBeNull();
    const contentProviderJson = JSON.stringify([
      { name: 'pub', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://cdn.test/' } },
      { name: 'c', store: 'content', intent: 'read-write', connector: { transport: 's3', endpoint: 'https://s3.test', bucket: 'b', prefix: 'p/', accessKeyId: 'a', secretAccessKey: 's', region: 'auto' } },
    ]);
    expect(hostSecretsOf({ SECRETS_KEY: SEAL_KEY, PROVIDERS: contentProviderJson })).not.toBeNull();

    // portableHostConfigOf
    expect(() => portableHostConfigOf({ PROVIDERS: '{bad' })).toThrow(ProjectConfigError);
    expect(() => portableHostConfigOf({ PROVIDERS: '[]' })).toThrow(ProjectConfigError);
    expect(() => portableHostConfigOf({
      PROVIDERS: JSON.stringify([{ name: 'c', store: 'content', intent: 'read', connector: { transport: 'web', url: 'https://c.test/' } }]),
    })).toThrow(ProjectConfigError);

    const hostCfg = portableHostConfigOf({
      PROVIDERS: contentProviderJson,
      PUBLIC_ORIGIN: 'https://site.test/',
      EDIT_PAGES: 'home, blog',
      PROJECT_ID: 'proj-h1',
      PLATFORM_DOMAIN: 'MOSETTA.TEST',
    });
    expect(hostCfg.publicOrigin).toBe('https://site.test');
    expect(hostCfg.editPages).toEqual(['home', 'blog']);
    expect(hostCfg.platformDomain).toBe('mosetta.test');

    // HostRunnerCache
    const cache = new HostRunnerCache();
    const r1 = cache.get(hostCfg, null);
    const r2 = cache.get(hostCfg, null);
    expect(r2).toBe(r1);
    const r3 = cache.get({ ...hostCfg, providerOrigin: 'https://other.test/' }, null);
    expect(r3).not.toBe(r1);

    // serveStandaloneHost short-circuits & error handling
    const sDisc = await serveStandaloneHost(new Request('https://site.test/.well-known'), {
      env: {},
      config: () => hostCfg,
      runner: () => r1,
      identityDiscovery: () => Response.json({ ok: true }),
    });
    expect(sDisc.status).toBe(200);

    const sCfgErr = await serveStandaloneHost(new Request('https://site.test/'), {
      env: {},
      config: () => {
        throw new ProjectConfigError('missing'); 
      },
      runner: () => r1,
    });
    expect(sCfgErr.status).toBe(500);

    const sBrowser = await serveStandaloneHost(new Request('https://site.test/'), {
      env: {},
      config: () => hostCfg,
      runner: () => r1,
      createIdentity: () => ({ handleBrowser: () => Promise.resolve(new Response('auth', { status: 302 })) } as never),
    });
    expect(sBrowser.status).toBe(302);

    // handleHostCallerOutbound: valid path delegates to serveInner; protected callback without admission -> 403
    const serveInner = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    const outboundProps = {
      credential: 'header.payload.signature',
      expiresAtMs: Date.now() + 60_000,
      destinations: [{
        origin: 'https://site.test',
        paths: [
          { path: '/__mosetta__/tools', methods: ['GET'] as const },
          { path: CONTENT_COMMAND_PATH, methods: ['POST'] as const },
        ],
      }],
    };
    const outOk = await handleHostCallerOutbound(
      new Request('https://site.test/__mosetta__/tools'),
      outboundProps,
      serveInner,
    );
    expect(outOk.status).toBe(200);
    expect(serveInner).toHaveBeenCalledOnce();

    // Protected content command without content admission -> 403 via fail
    const outBlocked = await handleHostCallerOutbound(
      new Request(`https://site.test${CONTENT_COMMAND_PATH}`, { method: 'POST' }),
      outboundProps,
      serveInner,
    );
    expect(outBlocked.status).toBe(403);
  });
});
