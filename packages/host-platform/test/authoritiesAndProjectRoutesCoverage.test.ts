import { CONTENT_COMMAND_PATH, PROJECT_MEMORY_PATH } from '@mosetta/content';
import { MEDIA_UPLOAD_PATH } from '@mosetta/content/media';
import { SITE_ICON_COMMAND_PATH } from '@mosetta/content/siteIconMutations';
import { IdentityError } from '@mosetta/identity';
import type { AccessPassVerifier } from '@mosetta/identity';
import type { IHostContext } from '@mosetta/server/storeCapability';
import type { IProjectRecord, ISqlDatabase } from '@mosetta/tenancy';
import { describe, expect, it, vi } from 'vitest';
import {
  personalPlatformConfigOf,
  platformContentSourcePolicyOf,
  platformOriginRulesOf,
  portablePlatformContentFor,
  portablePlatformPreviewConfigOf,
  portablePlatformPreviewReadConfigOf,
  portablePlatformProjectMemoryFor,
  portablePlatformResourceReadConfig,
  portablePlatformSiteIconFor,
} from '../src/wiring/platformWiringAuthorities';
import {
  assembleHostEventConfig,
  assertContentSourceForCallback,
  hostContentAuthorityOf,
  hostContentSourcePolicyOf,
  hostPersonalAuthorityOf,
  hostPlatformAuthorityOf,
  hostPlatformInternalClientOf,
  hostPreviewAuthorityOf,
  hostProjectMemoryAuthorityOf,
  hostResourceReadAuthorityOf,
  hostSourcePoliciesOf,
  mediaAuthorityOf,
} from '../src/wiring/hostWiringAuthorities';
import {
  boundedPlatformBody,
  platformAttachmentOf,
  platformAuthorityFetch,
} from '../src/host/platformExecution';
import {
  StoreTemplateError,
  contentDocuments,
  distributionsIssue,
  hostOf,
  markSiteChanged,
  platformDistributionsOf,
} from '../src/platform/provisioningStores';
import type { IContentStore } from '../src/platform/provisioningStores';
import { FORGE_PREFIX, platformRoutes } from '../src/platform/project';
import type { IProjectConfig } from '../src/platform/project';
import { HostPlatformUnavailableError } from '../src/errors';
import { ProjectConfigError } from '../src/host/hostConfigTypes';
import type { IHostConfig } from '../src/host/hostConfigTypes';
import type { IRootSourceAdmission } from '../src/bridges/sourcePolicyPort';
import type { IPortablePlatformConfig } from '../src/wiring/platformWiringConfig';
import { signSession } from '../src/tokens/tokens';

const HEX64 = 'a'.repeat(64);

describe('platformWiringAuthorities', () => {
  const providersJson = JSON.stringify([
    { name: 'plat-priv', store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://priv.test/plat/' } },
    { name: 'cab-priv', source: 'platform', store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://priv.test/cab/' } },
    { name: 'pub', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://pub.test/' } },
    { name: 'content', store: 'content', intent: 'read-write', connector: { transport: 'web', url: 'https://content.test/{subdomain}/' } },
  ]);

  it('derives origin rules, personalPlatformConfigOf, and all portable platform authority factories', () => {
    expect(platformOriginRulesOf(undefined, providersJson)).toBeUndefined();
    expect(platformOriginRulesOf('origin', undefined)).toBeUndefined();

    const rules = platformOriginRulesOf('origin', providersJson);
    expect(rules).toHaveLength(3);
    expect(rules?.map((r) => r.slot)).toEqual(['content', 'personal', 'platform']);

    const fakeDb = {} as ISqlDatabase;
    const pCfg = personalPlatformConfigOf({ ROOT_SOURCE_MODE: 'origin', PLATFORM_PROVIDERS: providersJson }, () => fakeDb);
    expect(pCfg.originRules).toHaveLength(3);
    expect(platformContentSourcePolicyOf({ ROOT_SOURCE_MODE: 'origin', PLATFORM_PROVIDERS: providersJson }, () => fakeDb)).toBeDefined();

    const platform = {
      storeTemplate: JSON.parse(providersJson),
      githubApp: null,
      githubInstallations: null,
      cabinetOrigin: null,
      secrets: null,
    } as unknown as IPortablePlatformConfig;
    const ctx = {
      database: fakeDb,
      platform,
      verifier: {} as AccessPassVerifier,
      ttlMs: 1000,
      contentFetch: fetch,
      internalDatabase: () => null,
    };

    expect(portablePlatformContentFor('p1', ctx)).toBeDefined();
    expect(portablePlatformSiteIconFor('p1', ctx)).toBeDefined();
    expect(portablePlatformResourceReadConfig(ctx).ttlMs).toBe(1000);
    expect(portablePlatformPreviewReadConfigOf(fakeDb, platform, 'tk').ticketKey).toBe('tk');
    expect(portablePlatformPreviewConfigOf(ctx, 'tk').ticketKey).toBe('tk');

    const admission = { slot: 'content', seal: { deploymentId: 'd1', revision: 1, pinId: HEX64 } } as IRootSourceAdmission;
    expect(() => portablePlatformProjectMemoryFor('p1', ctx, admission)).toThrow(IdentityError);
    expect(portablePlatformProjectMemoryFor('p1', { ...ctx, sourcePolicy: { bind: vi.fn(), check: vi.fn() } }, admission)).toBeDefined();
  });
});

describe('hostWiringAuthorities', () => {
  it('resolves all host authority ports, enforces callback guards, and assembles host event config', async () => {
    expect(hostPlatformInternalClientOf({})).toBeNull();
    const envWithPlatform = {
      PLATFORM: { fetch: vi.fn() },
      PLATFORM_ORIGIN: 'https://plat.internal',
      IDENTITY_INTERNAL_SECRET: 'sec',
      PROJECT_ID: 'proj-1',
    };
    expect(hostPlatformInternalClientOf(envWithPlatform)).not.toBeNull();
    expect(hostContentAuthorityOf(envWithPlatform)).toBeDefined();
    expect(hostSourcePoliciesOf({})).toBeUndefined();
    expect(hostPersonalAuthorityOf(envWithPlatform)).toBeDefined();
    expect(hostProjectMemoryAuthorityOf(envWithPlatform)).toBeDefined();
    expect(hostResourceReadAuthorityOf(envWithPlatform)).toBeDefined();
    expect(hostPlatformAuthorityOf(envWithPlatform)).toBeDefined();
    expect(hostPreviewAuthorityOf(envWithPlatform)).toBeDefined();
    expect(mediaAuthorityOf(envWithPlatform)).toBeDefined();

    // MEDIA_AUTHORITY without PROJECT_ID -> ProjectConfigError
    expect(() => mediaAuthorityOf({ MEDIA_AUTHORITY: {} as never })).toThrow(ProjectConfigError);

    // hostContentSourcePolicyOf with PROJECT_MEMORY_AUTHORITY fallback vs CONTENT_AUTHORITY vs neither
    expect(hostContentSourcePolicyOf({})).toBeUndefined();
    const memAuth = { bindProjectMemory: vi.fn().mockResolvedValue(null), command: vi.fn() };
    const memPolicy = hostContentSourcePolicyOf({ PROJECT_MEMORY_AUTHORITY: memAuth as never });
    expect(await memPolicy?.bind({} as never, 'content')).toBeNull();
    expect(await memPolicy?.bind({} as never, 'platform')).toBeNull();
    expect(memAuth.bindProjectMemory).toHaveBeenCalledOnce();

    const contentAuth = { bindContent: vi.fn().mockResolvedValue(null), command: vi.fn(), siteIcon: vi.fn() };
    const contentPolicy = hostContentSourcePolicyOf({ CONTENT_AUTHORITY: contentAuth });
    expect(await contentPolicy?.bind({} as never, 'content')).toBeNull();
    expect(await contentPolicy?.bind({} as never, 'platform')).toBeNull();

    // assertContentSourceForCallback
    for (const p of [CONTENT_COMMAND_PATH, PROJECT_MEMORY_PATH, SITE_ICON_COMMAND_PATH, MEDIA_UPLOAD_PATH]) {
      expect(() => assertContentSourceForCallback(p, undefined)).toThrow(IdentityError);
    }
    expect(() => assertContentSourceForCallback('/public', undefined)).not.toThrow();

    // assembleHostEventConfig with identity and createMediaFetch
    const createMediaFetch = vi.fn().mockResolvedValue(vi.fn());
    const identity = {
      handleBrowser: vi.fn(),
      callbackCaller: vi.fn(),
      delegate: vi.fn(),
      forward: vi.fn(),
      bindInvocation: vi.fn(),
    } as never;
    const assembled = await assembleHostEventConfig(
      new Request('https://site.test/'),
      { projectId: 'proj-1', sessionSecret: 's', providers: [] } as unknown as IHostConfig,
      { env: envWithPlatform, identity, createMediaFetch },
    );
    expect(createMediaFetch).toHaveBeenCalledOnce();
    expect(assembled.contentCommands).not.toBeNull();
    expect(assembled.execution).toBeDefined();
  });
});

describe('platformExecution', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const validAdmission = {
    slot: 'platform' as const,
    seal: { deploymentId: 'dep-1', revision: 1, pinId: HEX64 },
    admission: {
      mode: 'release' as const,
      moduleId: '@mosetta/platform@1.0.0/server',
      sourceUrl: 'https://src.test/s.js',
      source: { store: 'provider-private' as const, path: 's.js', integrity: 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', provider: 'platform' },
    },
  };

  it('covers boundedPlatformBody, platformAuthorityFetch, and platformAttachmentOf branches', async () => {
    // boundedPlatformBody: no body, valid body, oversized content-length
    const noBody = new Request('https://x.test/a', { method: 'GET' });
    expect(await boundedPlatformBody(noBody)).toBe(noBody);
    const withBody = await boundedPlatformBody(new Request('https://x.test/a', { method: 'POST', body: '{"ok":true}' }));
    expect(withBody).toBeInstanceOf(Request);
    const tooLarge = await boundedPlatformBody(new Request('https://x.test/a', {
      method: 'POST',
      headers: { 'content-length': String(17 * 1024 * 1024) },
      body: 'x',
    }));
    expect(tooLarge).toBeInstanceOf(Response);
    expect((tooLarge as Response).status).toBe(413);

    // platformAuthorityFetch
    expect(() => platformAuthorityFetch(new Request('https://x.test/'), undefined, {} as never)).toThrow(IdentityError);
    const invoke = vi.fn().mockResolvedValue(new Response('ok'));
    const authority = {
      admit: vi.fn().mockResolvedValue({ ok: true, value: validAdmission }),
      check: vi.fn().mockResolvedValue({ ok: true, value: validAdmission }),
      invoke,
    };
    expect((await platformAuthorityFetch(new Request('https://x.test/'), authority as never, {} as never)).status).toBe(200);

    // platformAttachmentOf: undefined when no authority
    expect(platformAttachmentOf({ bindInvocation: vi.fn() }, 'cab-1', undefined, undefined)).toBeUndefined();

    const port = { fetch: vi.fn() };
    const ctx = { exports: { PlatformControl: vi.fn().mockReturnValue(port) } } as unknown as IHostContext;
    const identity = {
      bindInvocation: vi.fn().mockImplementation(async (create: (sel: unknown) => Promise<unknown>) => create({
        credential: 'a.b.c',
        person: { id: 'u1', via: 'github', login: 'alice' },
        proof: { kind: 'session', sessionId: 's1', tokenId: 't1', via: ['github'], expiresAt: nowSec + 3600 },
      })),
    };
    const attach = platformAttachmentOf(identity, 'cab-1', authority, ctx, () => '1.2.3.4')!;

    // Non-action path / non-null endpoint -> null
    expect(await attach(new Request('https://x.test/public'), { endpoint: null } as never)).toBeNull();
    expect(await attach(new Request('https://x.test/api/server-action/x'), { endpoint: 'handler' } as never)).toBeNull();

    // Valid signed-in action
    const ok = await attach(new Request('https://x.test/api/server-action/myAccount', { method: 'POST', body: '{}' }), { endpoint: null } as never);
    expect(ok).not.toBeNull();
    expect(ok).not.toBeInstanceOf(Response);
    expect((ok as { store(): unknown }).store()).toBeNull();

    // Signed-out myAccount allowed without port; other signed-out action -> INVALID_PASS
    const signedOutAttach = platformAttachmentOf({ bindInvocation: vi.fn().mockResolvedValue(null) }, 'cab-1', authority, ctx)!;
    const anonMyAccount = await signedOutAttach(new Request('https://x.test/api/server-action/myAccount', { method: 'POST', body: '{}' }), { endpoint: null } as never);
    expect(anonMyAccount).not.toBeNull();
    await expect(signedOutAttach(new Request('https://x.test/api/server-action/deleteSite', { method: 'POST', body: '{}' }), { endpoint: null } as never))
      .rejects.toMatchObject({ code: 'INVALID_PASS' });

    // Missing PlatformControl export -> IDENTITY_UNAVAILABLE
    const noExport = platformAttachmentOf(identity, 'cab-1', authority, undefined)!;
    await expect(noExport(new Request('https://x.test/api/server-action/myAccount'), { endpoint: null } as never))
      .rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
  });
});

describe('provisioningStores', () => {
  it('covers hostOf, contentDocuments, markSiteChanged, platformDistributionsOf, distributionsIssue, and StoreTemplateError', async () => {
    const err = new StoreTemplateError('missing');
    expect(err.status).toBe(500);

    const sharedProj = { subdomain: 'alpha', mode: 'shared' } as IProjectRecord;
    const dedProj = { subdomain: 'platform', mode: 'dedicated' } as IProjectRecord;
    expect(hostOf(sharedProj, { projectsDomain: 'sites.test', platformDomain: 'mosetta.test' })).toBe('alpha.sites.test');
    expect(hostOf(dedProj, { projectsDomain: 'sites.test', platformDomain: 'mosetta.test' })).toBe('platform.mosetta.test');
    expect(hostOf(dedProj, { projectsDomain: 'sites.test', platformDomain: null })).toBe('platform.sites.test');

    // contentDocuments + markSiteChanged
    const store: IContentStore = {
      list: vi.fn().mockResolvedValue([]),
      get: vi.fn()
        .mockResolvedValueOnce(Response.json({ hello: 'world' }))
        .mockResolvedValueOnce(new Response(null, { status: 404 })),
      put: vi.fn()
        .mockResolvedValueOnce(new Response(null, { status: 200 }))
        .mockResolvedValueOnce(new Response(null, { status: 500 })),
      delete: vi.fn()
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
        .mockResolvedValueOnce(new Response(null, { status: 500 })),
    };
    const docs = contentDocuments(store);
    expect(await docs.read('a.json')).toEqual({ hello: 'world' });
    expect(await docs.read('missing.json')).toBeNull();
    await markSiteChanged(store);
    await expect(docs.write('fail.json', {})).rejects.toBeInstanceOf(HostPlatformUnavailableError);
    await docs.delete('a.json');
    await expect(docs.delete('fail.json')).rejects.toBeInstanceOf(HostPlatformUnavailableError);

    // platformDistributionsOf & distributionsIssue
    expect(platformDistributionsOf(null, 'https://cdn.test/')).toEqual([]);
    const indexForSwitch = {
      version: 1,
      palettes: {
        '@mosetta/base': { latest: '1.0.0', versions: ['1.0.0'], title: 'Base', base: true, description: 'Core', icon: 'i.svg', cover: 'c.png', source: 'https://github.com/m/b' },
        '@mosetta/editor': { latest: '1.0.0', versions: ['1.0.0'], internal: true },
        '@mosetta/internal': { latest: '1.0.0', versions: ['1.0.0'], internal: true },
        '@mosetta/blog': { latest: '2.0.0', versions: ['2.0.0'] },
      },
    };
    const dists = platformDistributionsOf(indexForSwitch, 'https://cdn.test/');
    const installed = platformDistributionsOf(indexForSwitch, 'https://cdn.test/', 'installed');
    expect(distributionsIssue(installed, ['@mosetta/editor'])).toBeNull();
    expect(distributionsIssue(installed, ['@mosetta/internal'])?.code).toBe('UNKNOWN_DISTRIBUTION');
    expect(dists).toHaveLength(2);
    expect(dists[0]).toMatchObject({ namespace: '@mosetta/base', base: true, iconUrl: 'https://cdn.test/@mosetta/base@1.0.0/i.svg' });
    expect(dists[1]).toMatchObject({ namespace: '@mosetta/blog', title: '@mosetta/blog', base: false });

    expect(distributionsIssue(dists, ['@mosetta/blog'])).toBeNull();
    expect(distributionsIssue(dists, ['@mosetta/unknown'])?.code).toBe('UNKNOWN_DISTRIBUTION');
    expect(distributionsIssue(dists, ['@mosetta/base'])?.code).toBe('BASE_DISTRIBUTION');
  });
});

describe('platformRoutes (project.ts)', () => {
  it('declares capabilities, describes forge/platformOrigin, serves forge assets and forge proxy', async () => {
    const secret = 'route-test-secret';
    const sessionToken = await signSession({ sub: 'u1', via: 'github', login: 'alice' }, secret, new Date(), 3600);
    const cookieHeader = { cookie: `mosetta_session=${sessionToken}` };
    const siteFetch = vi.fn().mockImplementation(() => Promise.resolve(new Response('asset-data', { status: 200 })));

    const assets: string[] = [];
    const forgeAssetFetch = vi.fn<typeof fetch>((input) => {
      const url = new Request(input).url;
      assets.push(url);
      if (url.endsWith('/manifest.json')) {
        return Promise.resolve(Response.json({
          version: 1, pkg: '@mosetta/forge', release: '1.2.3',
          entities: [{
            id: '@mosetta/forge@1.2.3/sandbox/component',
            assets: ['worker.bundle_deadbeef.mjs', 'esbuild_01234567.wasm', 'typescript.esm_../../foreign.mjs'],
          }],
        }));
      }
      return Promise.resolve(new Response('asset-data'));
    });
    const config: IProjectConfig = {
      providers: [{ name: 'pub', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://cdn.test/' } }],
      forgeAssetFetch,
      paletteCapabilities: {
        policy: () => ({ source: 'host', palette: '@mosetta/forge', version: '1.2.3', revision: 1, required: ['actions.invoke'], granted: ['actions.invoke'] }),
        offers: vi.fn(), put: vi.fn(), external: vi.fn(),
      },
      providerOrigin: 'https://cdn.test',
      publicOrigin: 'https://alpha.sites.test',
      sessionSecret: secret,
      authOrigin: null,
      accountUrl: null,
      people: new Map([['u1', [{ projectId: 'proj-1', permission: 'code.edit', scopeId: '*' }]]]),
      scopeIds: ['common'],
      editPages: [],
      loader: null,
      translator: null,
      projectId: 'proj-1',
      platformDomain: 'mosetta.test',
      cabinetOrigin: 'https://platform.mosetta.test',
      provisioning: null,
      repositories: {} as IProjectConfig['repositories'],
      palettes: {} as IProjectConfig['palettes'],
      members: {} as IProjectConfig['members'],
      scopes: {} as IProjectConfig['scopes'],
      siteCode: { api: 'https://api.mosetta.test', palette: 'acme' },
      siteFetch,
      identity: {
        invitationCommand: vi.fn().mockResolvedValue(Response.json({ ok: true })),
        delegate: vi.fn().mockResolvedValue({ accessToken: 'delegated-tok' }),
        caller: vi.fn().mockResolvedValue({
          person: { id: 'u1', via: 'github', login: 'alice' },
          proof: { kind: 'session', sessionId: 's1', tokenId: 't1', via: ['github'] },
          current: { projectId: 'proj-1', scopeIds: ['common'], may: [{ projectId: 'proj-1', permission: 'code.edit', scopeId: '*' }] },
        }),
      } as unknown as IProjectConfig['identity'],
    };

    const caps = platformRoutes.capabilities(config);
    expect(caps.repositories).toBeDefined();
    expect(caps.palettes).toBeDefined();
    expect(caps.members).toBeDefined();
    expect(caps.invitations).toBe('/__mosetta__/invitations');
    expect(caps.scopes).toBeDefined();

    expect(platformRoutes.describe(config)).toEqual({
      platformOrigin: 'https://platform.mosetta.test',
      forge: FORGE_PREFIX,
    });
    expect(platformRoutes.needsEditors(`${FORGE_PREFIX}/sources`)).toBe(true);
    expect(platformRoutes.needsEditors(`${FORGE_PREFIX}/assets/esbuild.wasm`)).toBe(false);

    // Invitations (configured vs missing -> 503)
    expect((await platformRoutes.serve(new Request('https://alpha.sites.test/__mosetta__/invitations'), config))?.status).toBe(200);
    expect((await platformRoutes.serve(new Request('https://alpha.sites.test/__mosetta__/invitations'), { ...config, identity: undefined }))?.status).toBe(503);

    // Forge assets: valid GET, valid HEAD, unknown asset -> 404, POST -> 404
    const assetGet = await platformRoutes.serve(new Request(`https://alpha.sites.test${FORGE_PREFIX}/assets/worker.bundle.mjs`), config);
    expect(assetGet?.status).toBe(200);
    expect(assetGet?.headers.get('content-type')).toBe('text/javascript; charset=utf-8');

    const assetHead = await platformRoutes.serve(new Request(`https://alpha.sites.test${FORGE_PREFIX}/assets/esbuild.wasm`, { method: 'HEAD' }), config);
    expect(assetHead?.status).toBe(200);
    expect(assetHead?.body).toBeNull();
    const versioned = (hash: string) => new Request(`https://alpha.sites.test${FORGE_PREFIX}/assets/esbuild_${hash}.wasm`);
    expect((await platformRoutes.serve(versioned('01234567'), config))?.status).toBe(200);
    expect((await platformRoutes.serve(versioned('01234568'), config))?.status).toBe(404);
    expect(assetGet?.headers.get('cache-control')).toBe('no-store');
    expect(assets.map(decodeURIComponent)).toContain('https://cdn.test/@mosetta/forge@1.2.3/sandbox/worker.bundle_deadbeef.mjs');
    expect(assets.map(decodeURIComponent)).toContain('https://cdn.test/@mosetta/forge@1.2.3/sandbox/esbuild_01234567.wasm');
    const worker = new Request(`https://alpha.sites.test${FORGE_PREFIX}/assets/worker.bundle.mjs`);
    for (const disconnected of [
      { ...config, paletteCapabilities: null },
      { ...config, disabledDistributions: ['@mosetta/forge'] },
      { ...config, paletteCapabilities: { ...config.paletteCapabilities!, policy: () => ({ ...config.paletteCapabilities!.policy('host', '@mosetta/forge')!, granted: [] }) } },
    ]) {
      const before = assets.length;
      expect((await platformRoutes.serve(worker, disconnected))?.status).toBe(404);
      expect(platformRoutes.describe(disconnected)).not.toHaveProperty('forge');
      expect((await platformRoutes.serve(new Request(`https://alpha.sites.test${FORGE_PREFIX}/sources`, { headers: cookieHeader }), disconnected))?.status).toBe(403);
      expect(assets).toHaveLength(before);
    }
    expect((await platformRoutes.serve(new Request(`https://alpha.sites.test${FORGE_PREFIX}/assets/typescript.esm.mjs`), config))?.status).toBe(404);

    expect((await platformRoutes.serve(new Request(`https://alpha.sites.test${FORGE_PREFIX}/assets/nope.bin`), config))?.status).toBe(404);
    expect((await platformRoutes.serve(new Request(`https://alpha.sites.test${FORGE_PREFIX}/assets/esbuild.wasm`, { method: 'POST' }), config))?.status).toBe(404);

    // Forge proxy: GET /sources, /released, /npm/foo, /framework/bar, POST /lock, POST /draft, unknown -> 404
    for (const [sub, method] of [
      ['/sources', 'GET'],
      ['/released', 'GET'],
      ['/npm/lodash', 'GET'],
      ['/framework/core', 'GET'],
      ['/lock', 'POST'],
      ['/draft', 'POST'],
    ]) {
      const res = await platformRoutes.serve(
        new Request(`https://alpha.sites.test${FORGE_PREFIX}${sub}`, {
          method,
          headers: { ...cookieHeader, ...(method === 'POST' ? { 'content-type': 'application/json', origin: 'https://alpha.sites.test' } : {}) },
          ...(method === 'POST' ? { body: '{}' } : {}),
        }),
        config,
      );
      expect(res?.status).toBe(200);
    }

    // Unknown forge endpoint -> 404
    const unknownForge = await platformRoutes.serve(
      new Request(`https://alpha.sites.test${FORGE_PREFIX}/unknown`, { headers: cookieHeader }),
      config,
    );
    expect(unknownForge?.status).toBe(404);

    // Missing siteCode -> 501
    const noForge = await platformRoutes.serve(
      new Request(`https://alpha.sites.test${FORGE_PREFIX}/sources`, { headers: cookieHeader }),
      { ...config, siteCode: null },
    );
    expect(noForge?.status).toBe(501);

    // Missing code.edit permission -> 403
    const noPerm = await platformRoutes.serve(
      new Request(`https://alpha.sites.test${FORGE_PREFIX}/sources`, { headers: cookieHeader }),
      { ...config, people: new Map([['u1', []]]) },
    );
    expect(noPerm?.status).toBe(403);
  });
});
