import { IdentityError } from '@mosetta/identity';
import type { IIdentityPersonAccess } from '@mosetta/identity';
import type { IHostContext, IPreviewResourceGrant } from '@mosetta/server/storeCapability';
import type { IProjectRecord, ISqlDatabase } from '@mosetta/tenancy';
import { describe, expect, it, vi } from 'vitest';
import {
  BUILDER_VERSION_HEADER,
  HttpBuildCoordinator,
  runBuildRequest,
} from '../src/platform/buildCoordinator';
import { assemblePlatformEventConfig } from '../src/wiring/platformWiringEvent';
import type { IPlatformServeOptions } from '../src/wiring/platformWiringServe';
import { PlatformRunnerPool } from '../src/wiring/platformWiringInternal';
import {
  handlePlatformCallerOutbound,
  handlePlatformPreviewRead,
  handlePlatformResourceReadInvocation,
  servePlatformRequest,
} from '../src/wiring/platformWiringEntrypoints';
import { portablePersonalMemoryFetch } from '../src/authorities/personal/personalHost';
import type { IRootPersonalInvocationProps } from '../src/bridges/personalAuthorityPort';
import { PERSONAL_BODY_MAX, personalExecutionOf } from '../src/host/personalExecution';
import { hostPreviewOf } from '../src/bridges/hostPreview';
import { signViewGrant } from '../src/tokens/tokens';
import { HostPlatformConfigError } from '../src/errors';
import { RegistrySchemaNotReady } from '../src/platform/registryDatabase';
import type { IRootSourceAdmission } from '../src/bridges/sourcePolicyPort';
import type { IProjectConfig } from '../src/platform/project';
import type { IPortablePlatformConfig } from '../src/wiring/platformWiringConfig';

const HEX64 = 'a'.repeat(64);

describe('HttpBuildCoordinator and runBuildRequest', () => {
  it('validates baseUrl, job, ping timeout/mismatch, lease freshness, and forwards valid build', async () => {
    expect(() => new HttpBuildCoordinator({ baseUrl: 'ftp://builder.test' })).toThrow(HostPlatformConfigError);
    expect(() => new HttpBuildCoordinator({ baseUrl: 'https://user:pass@builder.test' })).toThrow(HostPlatformConfigError);
    expect(() => new HttpBuildCoordinator({ baseUrl: 'https://builder.test?x=1' })).toThrow(HostPlatformConfigError);

    // Invalid job -> 403
    const coord = new HttpBuildCoordinator({ baseUrl: 'https://builder.test/', fetchImpl: vi.fn(), pingTimeoutMs: 0 });
    const badJobRes = await coord.run({ path: '/other' as '/build', version: '1.0', body: new ArrayBuffer(0) }, { fetch: vi.fn() });
    expect(badJobRes.status).toBe(403);

    // Ping timeout -> 503
    const timeoutCoord = new HttpBuildCoordinator({
      baseUrl: 'https://builder.test',
      fetchImpl: vi.fn().mockRejectedValue(new Error('down')),
      pingTimeoutMs: 0,
      pingIntervalMs: 1,
    });
    const tRes = await timeoutCoord.run({ path: '/build', version: '1.0', body: new ArrayBuffer(2) }, { fetch: vi.fn() });
    expect(tRes.status).toBe(503);

    // Version mismatch -> 503
    const mismatchCoord = new HttpBuildCoordinator({
      baseUrl: 'https://builder.test',
      fetchImpl: vi.fn().mockResolvedValue(new Response(null, { status: 204, headers: { [BUILDER_VERSION_HEADER]: '0.9' } })),
      pingTimeoutMs: 10,
    });
    const mRes = await mismatchCoord.run({ path: '/build', version: '1.0', body: new ArrayBuffer(2) }, { fetch: vi.fn() });
    expect(mRes.status).toBe(503);

    // Admission lease non-ok -> returns lease response
    const okPingFetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 204, headers: { [BUILDER_VERSION_HEADER]: '1.0' } }))
      .mockResolvedValueOnce(new Response('built-ok', { status: 200 }));
    const okCoord = new HttpBuildCoordinator({ baseUrl: 'https://builder.test', fetchImpl: okPingFetch, pingTimeoutMs: 10 });
    const leaseErr = await okCoord.run(
      { path: '/build', version: '1.0', body: new ArrayBuffer(2) },
      { fetch: vi.fn().mockResolvedValue(new Response('denied', { status: 403 })) },
    );
    expect(leaseErr.status).toBe(403);

    // Expired lease -> 403
    const expPingFetch = vi.fn().mockResolvedValue(new Response(null, { status: 204, headers: { [BUILDER_VERSION_HEADER]: '1.0' } }));
    const expCoord = new HttpBuildCoordinator({ baseUrl: 'https://builder.test', fetchImpl: expPingFetch, pingTimeoutMs: 10 });
    const expRes = await expCoord.run(
      { path: '/build', version: '1.0', body: new ArrayBuffer(2) },
      { fetch: vi.fn().mockResolvedValue(Response.json({ checkedAtMs: Date.now() - 10_000, deadlineMs: Date.now() - 1000 })) },
    );
    expect(expRes.status).toBe(403);

    // Happy path via runBuildRequest (plus invalid method/path -> 403)
    expect((await runBuildRequest(expCoord, '1.0', new Request('https://x.test/build', { method: 'GET' }), { fetch: vi.fn() })).status).toBe(403);
    expect((await runBuildRequest(expCoord, '1.0', new Request('https://x.test/other', { method: 'POST' }), { fetch: vi.fn() })).status).toBe(403);

    const happyFetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 204, headers: { [BUILDER_VERSION_HEADER]: '1.0' } }))
      .mockResolvedValueOnce(new Response('tar-out', { status: 200 }));
    const happyCoord = new HttpBuildCoordinator({ baseUrl: 'https://builder.test', fetchImpl: happyFetch, pingTimeoutMs: 10 });
    const happyRes = await runBuildRequest(
      happyCoord,
      '1.0',
      new Request('https://x.test/build-sources', { method: 'POST', body: 'abc' }),
      { fetch: vi.fn().mockResolvedValue(Response.json({ checkedAtMs: Date.now() - 1000, deadlineMs: Date.now() + 60_000 })) },
    );
    expect(happyRes.status).toBe(200);
    expect(await happyRes.text()).toBe('tar-out');
  });
});

describe('hostPreviewOf', () => {
  const secret = 'preview-secret-key';
  const grant: IPreviewResourceGrant = {
    target: { resourceId: 'res-1', incarnation: 'inc-1', accessVersion: 1 },
    proof: 'proof-mac-1',
  };

  it('handles issue, open, and held with signed preview cookie and FORBIDDEN fallback', async () => {
    // Missing binding -> IDENTITY_UNAVAILABLE
    const empty = hostPreviewOf(new Request('https://site.test/'), 'proj-1', null, undefined, null);
    await expect(empty.issue('home.draft1', Date.now() + 1000)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    expect(() => empty.open('home.draft1', grant)).toThrow(IdentityError);
    expect(await empty.held()).toBeNull();

    // Valid issue & open
    const binding = {
      issue: vi.fn().mockResolvedValue({ ok: true, value: grant }),
      open: vi.fn().mockResolvedValue({ ok: true, value: { reader: { fetch: vi.fn() }, isolationKey: 'iso-1' } }),
    };
    const identity = {
      forward: vi.fn().mockImplementation(async (req: Request, send: (r: Request) => Promise<Response>) => {
        const headers = new Headers(req.headers);
        headers.set('authorization', 'Bearer tok.val.sig');
        return send(new Request(req, { headers }));
      }),
    };
    const preview = hostPreviewOf(new Request('https://site.test/'), 'proj-1', identity, binding, secret);
    expect(await preview.issue('home.draft1', Date.now() + 60_000)).toEqual(grant);
    expect(await preview.open('home.draft1', grant)).toMatchObject({ isolationKey: 'iso-1' });

    // issue without bearer token -> INVALID_PASS
    const noBearer = hostPreviewOf(
      new Request('https://site.test/'),
      'proj-1',
      { forward: async (req, send) => send(req) },
      binding,
      secret,
    );
    await expect(noBearer.issue('home.draft1', Date.now() + 60_000)).rejects.toMatchObject({ code: 'INVALID_PASS' });

    // held() with valid signed view grant cookie
    const signedCookie = await signViewGrant(
      { sub: 'u1', via: 'github', login: 'alice' },
      'site.test',
      { previewToken: 'home.draft1', override: null, resource: grant },
      secret,
      new Date(),
      3600,
      null,
      'proj-1',
    );
    const reqWithCookie = new Request('https://site.test/?previewToken=home.draft1', {
      headers: { cookie: `mosetta-preview.home.draft1=${signedCookie}` },
    });
    const withCookie = hostPreviewOf(reqWithCookie, 'proj-1', identity, binding, secret);
    const view1 = await withCookie.held();
    const view2 = await withCookie.held();
    expect(view1).toMatchObject({ isolationKey: 'iso-1' });
    expect(view2).toBe(view1);

    // held() when binding.open returns FORBIDDEN -> returns null
    const forbBinding = {
      issue: vi.fn(),
      open: vi.fn().mockResolvedValue({ ok: false, code: 'FORBIDDEN' }),
    };
    const withForb = hostPreviewOf(reqWithCookie, 'proj-1', identity, forbBinding, secret);
    expect(await withForb.held()).toBeNull();
  });
});

describe('personalExecutionOf and portablePersonalMemoryFetch', () => {
  const admission: IRootSourceAdmission = {
    slot: 'personal',
    seal: { deploymentId: 'dep-1', revision: 1, pinId: HEX64 },
    admission: { mode: 'release', moduleId: 'm1', integrity: 'sha256-x' },
  } as unknown as IRootSourceAdmission;

  it('personalExecutionOf filters actions, checks policies/exports/session, and enforces body size limit', async () => {
    const policies = {
      bind: vi.fn().mockResolvedValue(admission),
      check: vi.fn().mockResolvedValue(undefined),
    };
    const nowSec = Math.floor(Date.now() / 1000);
    const identity = {
      bindInvocation: vi.fn().mockImplementation(async (create: (sel: unknown) => Promise<unknown>) => create({
        credential: 'a.b.c',
        person: { id: 'u1', via: 'github', login: 'alice' },
        proof: { kind: 'session', sessionId: 's1', tokenId: 't1', via: ['github'], expiresAt: nowSec + 3600 },
      })),
    };
    const port = { fetch: vi.fn() };
    const ctx = { exports: { PersonalMemory: vi.fn().mockReturnValue(port) } } as unknown as IHostContext;
    const exec = personalExecutionOf(identity, 'proj-1', policies, ctx, () => '1.2.3.4');

    // Non-matching endpoint or action -> null
    expect(await exec(new Request('https://site.test/listConversations'), { endpoint: 'handler' } as never)).toBeNull();
    expect(await exec(new Request('https://site.test/otherAction'), { endpoint: null } as never)).toBeNull();

    // Missing PersonalMemory export -> IDENTITY_UNAVAILABLE
    const execNoExport = personalExecutionOf(identity, 'proj-1', policies, undefined);
    await expect(execNoExport(new Request('https://site.test/listConversations'), { endpoint: null } as never))
      .rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });

    // Oversized content-length -> 413
    const tooBig = await exec(
      new Request('https://site.test/listConversations', { method: 'POST', headers: { 'content-length': String(PERSONAL_BODY_MAX + 1) }, body: '{}' }),
      { endpoint: null } as never,
    );
    expect(tooBig).toBeInstanceOf(Response);
    expect((tooBig as Response).status).toBe(413);

    // Valid execution
    const ok = await exec(
      new Request('https://site.test/listConversations', { method: 'POST', body: '{}' }),
      { endpoint: null } as never,
    );
    expect(ok).not.toBeNull();
    expect(ok).not.toBeInstanceOf(Response);
    const res = ok as Exclude<Awaited<ReturnType<typeof exec>>, Response | null>;
    expect(res.personal).toBe(port);
    expect(res.store()).toBeNull();

    // Non-session proof -> FORBIDDEN
    const delegatedIdentity = {
      bindInvocation: vi.fn().mockImplementation(async (create: (sel: unknown) => Promise<unknown>) => create({
        credential: 'a.b.c',
        person: { id: 'u1', via: 'github', login: 'alice' },
        proof: { kind: 'delegated', sessionId: 's1', tokenId: 't1', via: ['github'], expiresAt: nowSec + 3600 },
      })),
    };
    const execDel = personalExecutionOf(delegatedIdentity, 'proj-1', policies, ctx);
    await expect(execDel(new Request('https://site.test/listConversations'), { endpoint: null } as never))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('portablePersonalMemoryFetch validates slot, endpoint, method, JSON, command schema, and error mapping', async () => {
    const props: IRootPersonalInvocationProps = {
      credential: 'a.b.c',
      expiresAtMs: Date.now() + 60_000,
      projectId: 'proj-1',
      personId: 'u1',
      sessionId: 's1',
      tokenId: 't1',
      admission: { mode: 'release', moduleId: 'm1', integrity: 'sha256-x' },
      sourcePolicy: admission,
    } as unknown as IRootPersonalInvocationProps;

    const runtime = {
      database: () => ({} as ISqlDatabase),
      policies: () => ({ check: vi.fn().mockResolvedValue({ allowed: true }), bind: vi.fn() } as never),
    };
    const interactive = vi.fn().mockResolvedValue(null as IIdentityPersonAccess | null);

    // Wrong slot -> 403
    const badSlot = await portablePersonalMemoryFetch(
      new Request('https://personal-memory.invalid/v1/personal-memory', { method: 'POST', body: '{}' }),
      interactive,
      { ...props, sourcePolicy: { ...admission, slot: 'content' } as unknown as IRootSourceAdmission },
      runtime,
    );
    expect(badSlot.status).toBe(403);

    // Wrong URL / method / invalid JSON / invalid command / invalid operationId -> 400
    const badUrl = await portablePersonalMemoryFetch(new Request('https://other.invalid/x', { method: 'POST' }), interactive, props, runtime);
    expect(badUrl.status).toBe(400);

    const badJson = await portablePersonalMemoryFetch(
      new Request('https://personal-memory.invalid/v1/personal-memory', { method: 'POST', body: '{bad' }),
      interactive,
      props,
      runtime,
    );
    expect(badJson.status).toBe(400);

    const badCmd = await portablePersonalMemoryFetch(
      new Request('https://personal-memory.invalid/v1/personal-memory', {
        method: 'POST',
        body: JSON.stringify({ command: 'nope', input: {}, operationId: 'op-1234567890123456' }),
      }),
      interactive,
      props,
      runtime,
    );
    expect(badCmd.status).toBe(400);

    const badKeepInput = await portablePersonalMemoryFetch(
      new Request('https://personal-memory.invalid/v1/personal-memory', {
        method: 'POST',
        body: JSON.stringify({ command: 'keep', input: { id: 'c1', title: 't', state: 'not-obj' }, operationId: 'op-1234567890123456' }),
      }),
      interactive,
      props,
      runtime,
    );
    expect(badKeepInput.status).toBe(400);

    // Valid list command with unconfigured releases -> 503 IDENTITY_UNAVAILABLE
    const listUnauth = await portablePersonalMemoryFetch(
      new Request('https://personal-memory.invalid/v1/personal-memory', {
        method: 'POST',
        body: JSON.stringify({ command: 'list', input: {}, operationId: 'op-1234567890123456' }),
      }),
      interactive,
      props,
      runtime,
    );
    expect(listUnauth.status).toBe(503);
  });
});

describe('platformWiringEvent and platformWiringEntrypoints', () => {
  it('assembles platform event config with default binders, media route check, and command dispatchers', async () => {
    const project: IProjectRecord = {
      id: 'proj-e1',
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
    const identity = {
      forward: vi.fn().mockImplementation(async (r: Request, fn: (x: Request) => Promise<Response>) => fn(r)),
      bindInvocation: vi.fn(),
    } as never;

    const createMediaFetch = vi.fn().mockReturnValue(vi.fn());
    const contentHandle = vi.fn().mockResolvedValue(new Response('c-ok'));
    const iconHandle = vi.fn().mockResolvedValue(new Response('i-ok'));

    const options: IPlatformServeOptions = {
      internalSecret: 'sec',
      runnerPool: new PlatformRunnerPool(4),
      platformConfig: () => ({} as IPortablePlatformConfig),
      sourcePolicies: () => undefined,
      contentSourcePolicy: () => ({ bind: vi.fn().mockResolvedValue(null), check: vi.fn() }),
      personalPlatformRuntime: () => ({ policies: () => ({ bind: vi.fn(), check: vi.fn() }) } as never),
      controlAuthority: () => undefined,
      previewConfig: () => ({} as never),
      previewReadConfig: () => ({} as never),
      resourceReadConfig: () => ({} as never),
      contentFetch: () => fetch,
      contentFor: () => ({ handle: contentHandle }),
      siteIconFor: () => ({ handle: iconHandle }),
      projectMemoryFor: () => ({ fetch: vi.fn() }),
      mediaAvailable: () => Promise.resolve(true),
      createMediaFetch,
      createServiceCall: () => vi.fn(),
    };

    const assembled = await assemblePlatformEventConfig(
      new Request('https://alpha.sites.mosetta.test/__mosetta__/project'),
      options,
      {
        url: new URL('https://alpha.sites.mosetta.test/__mosetta__/project'),
        project,
        platform: {} as IPortablePlatformConfig,
        config: { sessionSecret: 's', providers: [] } as unknown as IProjectConfig,
        siteFetch: fetch,
        identity,
      },
    );

    expect(createMediaFetch).toHaveBeenCalledOnce();
    expect(assembled.mediaFetch).toBeDefined();
    expect(await assembled.contentSourcePolicy?.bind({} as never, 'content')).toBeNull();
    expect((await assembled.contentCommands?.(new Request('https://x.test/')))?.status).toBe(200);
    expect((await assembled.siteIcon?.(new Request('https://x.test/')))?.status).toBe(200);
    await expect(assembled.projectMemoryCommands?.(new Request('https://x.test/'))).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Default resourceRead binder without ctx.exports.ResourceReadInvocation -> IDENTITY_UNAVAILABLE
    await expect(assembled.resourceReadAuthority?.bindStore('proj-e1', 'tok')).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
  });

  it('covers servePlatformRequest, handlePlatformCallerOutbound, handlePlatformResourceReadInvocation, and handlePlatformPreviewRead', async () => {
    const internalHttp = { handle: vi.fn().mockResolvedValue(null) } as never;
    const baseReqOpts = {
      internalSecret: 'sec',
      allowedIps: '10.0.0.1',
      previewKey: 'pkey',
      clientIp: () => '10.0.0.1',
      projectAuthorizationSource: () => ({ read: vi.fn(), check: vi.fn() }) as never,
      previewReadConfig: () => ({} as never),
      contentFetch: () => fetch,
      internalHttp: () => internalHttp,
      serveProject: vi.fn().mockResolvedValue(new Response('ok', { status: 200 })),
    };

    // Allowed IP passes to serveProject
    const rOk = await servePlatformRequest(new Request('https://alpha.sites.mosetta.test/'), baseReqOpts);
    expect(rOk.status).toBe(200);

    // Blocked IP without preview cookie -> 403/404 from closedTo
    const rClosed = await servePlatformRequest(new Request('https://alpha.sites.mosetta.test/'), {
      ...baseReqOpts,
      clientIp: () => '9.9.9.9',
    });
    expect(rClosed.status).toBe(403);

    // serveProject throwing -> handled by onError
    const rErr = await servePlatformRequest(new Request('https://alpha.sites.mosetta.test/'), {
      ...baseReqOpts,
      serveProject: vi.fn().mockRejectedValue(new IdentityError('FORBIDDEN')),
    });
    expect(rErr.status).toBe(403);

    // handlePlatformCallerOutbound: routes API origin to platform.api, platform site to serveInner
    const apiFetch = vi.fn().mockResolvedValue(new Response('api-ok', { status: 200 }));
    const serveInner = vi.fn().mockResolvedValue(new Response('inner-ok', { status: 200 }));
    const platform = {
      platformDomain: 'mosetta.test',
      projectsDomain: 'sites.mosetta.test',
      api: { fetch: apiFetch },
      registry: {
        bySubdomain: (s: string) => Promise.resolve((s === 'alpha' ? { id: 'p1' } : null)),
        byCustomDomain: () => Promise.resolve(null),
      },
    } as unknown as IPortablePlatformConfig;
    const outProps = {
      credential: 'h.p.s',
      expiresAtMs: Date.now() + 60_000,
      destinations: [
        { origin: 'https://api.mosetta.test', paths: [{ path: '/v1/x', methods: ['GET'] as const }] },
        { origin: 'https://alpha.sites.mosetta.test', paths: [{ path: '/__mosetta__/tools', methods: ['GET'] as const }] },
      ],
    };
    const outApi = await handlePlatformCallerOutbound(
      new Request('https://api.mosetta.test/v1/x'),
      outProps,
      { platform: () => platform, internalSecret: 'sec', serveInner },
    );
    expect(outApi.status).toBe(200);
    expect(apiFetch).toHaveBeenCalledOnce();

    const outSite = await handlePlatformCallerOutbound(
      new Request('https://alpha.sites.mosetta.test/__mosetta__/tools'),
      outProps,
      { platform: () => platform, internalSecret: 'sec', serveInner },
    );
    expect(outSite.status).toBe(200);
    expect(serveInner).toHaveBeenCalledOnce();

    // handlePlatformResourceReadInvocation error telemetry + RegistrySchemaNotReady classification
    const rReadErr = await handlePlatformResourceReadInvocation(
      new Request('https://x.test/'),
      {} as never,
      {
        resourceReadConfig: () => {
          throw new RegistrySchemaNotReady(); 
        },
        contentFetch: () => fetch,
      },
    );
    expect(rReadErr.status).toBe(503);

    // handlePlatformPreviewRead maps FORBIDDEN -> 404, other error -> fail
    const rPrevForb = await handlePlatformPreviewRead(
      new Request('https://x.test/'),
      {} as never,
      {
        previewReadConfig: () => {
          throw new IdentityError('FORBIDDEN'); 
        },
        contentFetch: () => fetch,
      },
    );
    expect(rPrevForb.status).toBe(404);

    const rPrevOther = await handlePlatformPreviewRead(
      new Request('https://x.test/'),
      {} as never,
      {
        previewReadConfig: () => {
          throw new IdentityError('IDENTITY_UNAVAILABLE'); 
        },
        contentFetch: () => fetch,
      },
    );
    expect(rPrevOther.status).toBe(503);
  });
});
