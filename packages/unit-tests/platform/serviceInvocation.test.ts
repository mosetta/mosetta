import { serviceTechnicalWorkflow } from './serviceTechnicalWorkflow';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { AccessKeyRepository, AccessPassIssuer, AccessPassPolicy, AccessPassVerifier, CurrentIdentity, CurrentProjectAccess,
  IdentityError, IdentityService, IdentitySessionManager, MemoryIdentitySessions } from '../../identity/src/identity';
import type { IIdentityRequestCaller } from '../../identity/src/identity';
import { callerOutboundRequest, hostCallbackDestinations } from '../../host-platform/src/host';
import { serveProjectCapabilities } from '../../host-platform/src/capabilities/projectCapabilitiesRoute';
import type { ICapabilitiesPort, ICapabilitiesSiteSnapshot } from '../../host-platform/src/capabilities/capabilitiesHttp';
import type { IProjectConfig } from '../../host-platform/src/platform/project';
import { SITE_PERMISSIONS } from '../../content/src/permissionCatalogue';
import { ProjectAccess, PROJECT_ACCESS_HEADER } from '../../server-action/src/access/access';
import type { IProjectAllowance } from '../../server-action/src/access/access';
import { BLOCK_GIVEN_HEADER, BLOCK_HEADER, BLOCK_ORIGIN_HEADER, DRAFT_ACCESS_HEADER, ENDPOINT_HEADER, IDENTITY_HEADER,
  PUBLISH_TARGET_HEADER, SERVICE_CALL_HEADER, SITE_HEADER, fullServerTileId, HostContextCodec } from '../../server-action/src/core/core';
import type { ICallerFetch } from '../../server-action/src/core/core';
import type { IExecutionTarget, IRequestExecution } from '../../server/src/FactoryGate';
import { CODE_GRANT, INSTALLATIONS_PATH, MEDIA_GRANT, PREVIEWS_GRANT, REPOSITORIES_GRANT, SERVICES_PATH, ServiceHandshakeController, ServiceManagementController, ServiceProxyClient } from '../../services/src/protocolEntry';
import type { IInstallation, IInstallations, IServiceConnection, IServiceConnections, IServicesHost } from '../../services/src/protocolEntry';
import { ConsumerServiceInvocation, PublisherServiceInvocation } from '../../services/src/protocolEntry';
import type { IServiceInvocationPlan, IServicePublisherPorts, TServiceRun } from '../../services/src/protocolEntry';

const SHOP = 'https://shop.test';
const PUBLISHER = 'https://assistant.test';
const API = 'https://api.test';
const PROJECT = 'consumer-project';
const BRAND = '@mosetta/assistant';
const VERSION = '1.2.3';
const MODULE = fullServerTileId({ namespace: BRAND, name: 'chat', version: VERSION });
const TURN = `/api/server-action/${MODULE}/turn`;
const CONTENT = '@mosetta/editor@0.0.84/content/server';
const MEMORY = '@mosetta/editor@0.0.84/memory/server';
const TARGET: IExecutionTarget = { moduleId: MODULE, source: { store: 'provider-private', path: 'chat.server.js' }, endpoint: null };
const BLOCK = HostContextCodec.encodeBlock({ page: 'home', node: 'chat', reference: '@mosetta/assistant@1.2.3/chat', settings: { greeting: 'Hello' }, draft: false });
const grants = () => ['@mosetta/editor/content', '@mosetta/editor/memory', CODE_GRANT, MEDIA_GRANT, PREVIEWS_GRANT, REPOSITORIES_GRANT];
const policy = new AccessPassPolicy({ issuer: 'https://root.test', audience: 'mosetta:services' });
let keys: AccessKeyRepository;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256', { extractable: true });
  keys = new AccessKeyRepository({ keys: [{ ...await exportJWK(pair.privateKey), kid: 'service-invocation-review' }] }, 'service-invocation-review');
});
afterEach(() => vi.restoreAllMocks());

function connection(grant = grants()): IServiceConnection {
  return { brand: BRAND, publisher: PUBLISHER, installation: 'installation_1', key: 'msi_technical-only', version: VERSION,
    grant, at: new Date().toISOString(), by: 'owner' };
}

function rawRequest(origin = SHOP, path = TURN, method = 'POST') {
  return new Request(origin + path, { method, headers: {
    authorization: 'Bearer mst_forged-owner', cookie: '__Host-mosetta-session=owner; app=cookie',
    [IDENTITY_HEADER]: '{"id":"forged-owner","may":[{"permission":"*"}]}',
    [PROJECT_ACCESS_HEADER]: 'forged-project', [SITE_HEADER]: 'forged-site', [SERVICE_CALL_HEADER]: '1',
    [BLOCK_GIVEN_HEADER]: 'forged-block', [BLOCK_HEADER]: 'forged-block', [BLOCK_ORIGIN_HEADER]: 'page=other&node=owner',
    [DRAFT_ACCESS_HEADER]: '1', [ENDPOINT_HEADER]: 'forged-endpoint', [PUBLISH_TARGET_HEADER]: 'forged-target',
    'x-mosetta-vouched': 'owner', 'x-mosetta-service-person': 'forged-person', 'x-mosetta-service-site': 'forged-site',
    'x-mosetta-service-code': 'forged-code', 'x-mosetta-service-block': 'forged-block', 'x-application-word': 'kept',
  }, ...(method === 'POST' ? { body: '{"projectId":"foreign","role":"owner"}' } : {}) });
}

function expectClean(request: Request) {
  for (const name of ['authorization', 'cookie', IDENTITY_HEADER, PROJECT_ACCESS_HEADER, SITE_HEADER, SERVICE_CALL_HEADER,
    BLOCK_GIVEN_HEADER, BLOCK_HEADER, BLOCK_ORIGIN_HEADER, DRAFT_ACCESS_HEADER, ENDPOINT_HEADER, PUBLISH_TARGET_HEADER,
    'x-mosetta-vouched', 'x-mosetta-service-person', 'x-mosetta-service-site', 'x-mosetta-service-code', 'x-mosetta-service-block']) {
    expect(request.headers.has(name), name).toBe(false);
  }
  expect(request.headers.get('x-application-word')).toBe('kept');
}

function connections(read: () => IServiceConnection | null): IServiceConnections {
  return {
    get: vi.fn(() => Promise.resolve(read())), list: () => Promise.resolve(read() ? [read()!] : []),
    put: () => Promise.reject(new Error('invocation must not change a connection')),
    remove: () => Promise.reject(new Error('invocation must not remove a connection')),
    decline: () => Promise.reject(new Error('invocation must not decline a service')), declined: () => Promise.resolve(new Set()),
  };
}

async function fixture(ttlMs = 10_000) {
  let time = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => time);
  const seconds = () => Math.floor(time / 1000);
  const sessions = new MemoryIdentitySessions();
  const manager = new IdentitySessionManager(policy, keys, sessions, seconds);
  const human = await manager.open({ personId: 'alice', kind: 'session', label: 'Browser' });
  const floor = ['content.read', 'content.edit', '@mosetta/assistant.use'].map((permission) => ({ projectId: PROJECT, permission, scopeId: 'common' }));
  floor.push({ projectId: PROJECT, permission: 'code.edit', scopeId: '*' });
  const program = await manager.open({ personId: 'alice', kind: 'program', label: 'Program', grant: { id: 'program-floor', ceiling: floor } });
  const verifier = new AccessPassVerifier(policy, keys, seconds);
  const parent = await verifier.verify(human.accessToken);
  await sessions.createGrant({ id: 'service-child', personId: 'alice', sessionId: human.sessionId, kind: 'delegated', audience: policy.audience,
    ceiling: floor, issuedAt: seconds(), expiresAt: parent.expiresAt, revokedAt: null, parentTokenId: parent.tokenId });
  const delegated = await new AccessPassIssuer(policy, keys, seconds).issue({ personId: 'alice', sessionId: human.sessionId,
    kind: 'delegated', grantId: 'service-child', parent, sessionExpiresAt: human.sessionExpiresAt, via: ['trusted-consumer'] });
  let accessRevision = 1;
  let sourceMay: readonly IProjectAllowance[] = [{ projectId: PROJECT, permission: '*', scopeId: '*' }];
  let selected = delegated;
  let unavailable = false;
  const reads = vi.fn((_person: string, projectId: string) => unavailable ? Promise.reject(new IdentityError('IDENTITY_UNAVAILABLE')) : Promise.resolve({ projectId, accessRevision, scopeIds: ['common', 'blog'], may: sourceMay,
    operations: SITE_PERMISSIONS, checkedAtMs: time, expiresAtMs: time + 10_000 }));
  const current = new CurrentProjectAccess(sessions, sessions, { read: reads }, () => time, ttlMs);
  const service = new IdentityService(keys, verifier, new CurrentIdentity(sessions, sessions, () => time), current, manager,
    { person: (id) => Promise.resolve({ id, login: 'Иван 😀 café', via: 'https://upstream.test' }) });
  const caller = vi.fn(async (): Promise<IIdentityRequestCaller> => ({ proof: await verifier.verify(selected),
    current: await service.current(selected, PROJECT, { fresh: true }), person: await service.profile(selected) }));
  const originalGrant = grants();
  const plan: IServiceInvocationPlan = { consumerOrigin: SHOP, consumerProjectId: PROJECT, publisherOrigin: PUBLISHER,
    brand: BRAND, version: VERSION, installation: 'installation_1', grant: originalGrant, block: BLOCK };
  let activeConnection: IServiceConnection | null = connection();
  let installation: IInstallation | null = { id: plan.installation, keyHash: 'technical-hash', consumer: SHOP, brand: BRAND, version: VERSION,
    grant: grants(), person: { id: 'unverified-contact', via: 'contact', login: 'Not the caller' }, status: 'active', createdAt: new Date(time).toISOString() };
  const installed: IInstallations = {
    byId: vi.fn(() => Promise.resolve(installation)), list: () => Promise.resolve(installation ? [installation] : []),
    create: () => Promise.reject(new Error('invocation must not create an installation')),
    setStatus: vi.fn((_id, status) => {
      if (installation) installation = { ...installation, status }; return Promise.resolve();
    }),
  };
  const outbound: Request[] = [];
  const callback = vi.fn((): Promise<ICallerFetch> => Promise.resolve({ fetch: (request) => {
    outbound.push(request); return Promise.resolve(Response.json({ ok: true }));
  } }));
  let code = { api: API, palette: 'shop', projectId: PROJECT };
  const ports: IServicePublisherPorts = { installations: installed, connection: vi.fn(() => Promise.resolve(activeConnection)), caller, callback,
    code: vi.fn(() => Promise.resolve(code)) };
  const invocation = new PublisherServiceInvocation(plan, ports);
  const calls: IRequestExecution[] = [];
  const run: TServiceRun = async (request, override) => {
    if (!override) throw new Error('The trusted dispatcher must receive an execution override');
    const execution = await override(request, TARGET);
    if (execution instanceof Response) return execution;
    calls.push(execution);
    return Response.json({ ok: true });
  };
  return { invocation, ports, installed, caller, reads, plan, originalGrant, callback, calls, outbound, delegated, program, human, sessions, run,
    setConnection: (value: IServiceConnection | null) => {
      activeConnection = value;
    },
    setInstallation: (value: Partial<IInstallation>) => {
      if (installation) installation = { ...installation, ...value };
    },
    setUnavailable: () => {
      unavailable = true;
    },
    setMay: (value: readonly IProjectAllowance[]) => {
      sourceMay = value; accessRevision += 1;
    },
    setCode: (value: typeof code) => {
      code = value;
    }, use: (token: string) => {
      selected = token;
    },
    advance: (ms: number) => {
      time += ms;
    } };
}

describe('consumer service invocation through its private bridge', () => {
  it('rereads the connection and sends only a clean request plus data-only selectors to the trusted transport', async () => {
    let current: IServiceConnection | null = connection();
    const held = connections(() => current);
    const dispatch = vi.fn(async (request: Request, plan: IServiceInvocationPlan) => {
      expectClean(request);
      expect(new URL(request.url).origin).toBe(PUBLISHER);
      expect(request.redirect).toBe('manual');
      expect(await request.json()).toEqual({ projectId: 'foreign', role: 'owner' });
      expect(plan).toEqual({ consumerOrigin: SHOP, consumerProjectId: PROJECT, publisherOrigin: PUBLISHER, brand: BRAND,
        version: VERSION, installation: 'installation_1', grant: grants(), block: BLOCK });
      expect(JSON.stringify(plan)).not.toContain(current?.key);
      return Response.json({ ok: true });
    });
    const port = new ConsumerServiceInvocation({ consumerOrigin: SHOP, consumerProjectId: PROJECT, connections: held, transport: { dispatch } });
    const selected = { brand: BRAND, publisher: PUBLISHER, installation: 'installation_1', block: BLOCK };
    expect((await port.invoke(rawRequest(), selected)).status).toBe(200);
    current = { ...connection(), installation: 'replacement-installation' };
    await expect(port.invoke(rawRequest(), selected)).rejects.toMatchObject({ status: 403 });
    current = null;
    await expect(port.invoke(rawRequest(), selected)).rejects.toMatchObject({ status: 403 });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(held.get).toHaveBeenCalledTimes(3);
  });

  it('fails closed without a private invocation port instead of using connection keys or forged HTTP identity', async () => {
    const fetchImpl = vi.fn(() => Promise.reject(new Error('HTTP must not be used for human invocation')));
    const host: IServicesHost = { secret: 'technical-proof-only', connections: null, installations: null, fetch: fetchImpl, runAction: null };
    const response = await new ServiceProxyClient(host).forward(rawRequest(), connection(), BLOCK);
    expect(response.status).toBe(501);
    expect(await response.json()).toMatchObject({ error: { code: 'PRIVATE_SERVICE_UNAVAILABLE' } });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([['https://foreign.test', TURN], [SHOP, TURN.replace('@1.2.3/', '@9.0.0/')], [SHOP, TURN.replace('/@mosetta/assistant@', '/foreign@')]])('rejects mismatched consumer origin or connected module version: %s %s', async (origin, path) => {
    const dispatch = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    const port = new ConsumerServiceInvocation({ consumerOrigin: SHOP, consumerProjectId: PROJECT, connections: connections(() => connection()), transport: { dispatch } });
    await expect(port.invoke(rawRequest(origin, path), { brand: BRAND, publisher: PUBLISHER, installation: 'installation_1', block: null })).rejects.toMatchObject({ status: 403 });
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe('publisher delegated admission and per-operation bounds', () => {
  it('passes real bounded delegated metadata and consumer context only after the router selects the actual module', async () => {
    const f = await fixture();
    let routed: Request | null = null;
    const run: TServiceRun = async (request, override) => {
      routed = request;
      expect(request.headers.has(IDENTITY_HEADER)).toBe(false);
      expect(request.headers.has('authorization')).toBe(false);
      expect(request.headers.has('cookie')).toBe(false);
      expect(request.headers.get(BLOCK_GIVEN_HEADER)).toBe(BLOCK);
      if (!override) throw new Error('Missing private execution override');
      const executed = await override(request, TARGET);
      if (executed instanceof Response) return executed;
      f.calls.push(executed);
      return Response.json({ ok: true });
    };
    expect((await f.invocation.admit(rawRequest(PUBLISHER), run)).status).toBe(200);
    expect(routed).not.toBeNull();
    const executed = f.calls[0];
    expect(HostContextCodec.parseCaller(executed.request.headers.get(IDENTITY_HEADER))).toMatchObject({ via: 'service', site: SHOP, installation: 'installation_1', kind: 'delegated',
      person: { id: 'alice', login: 'Иван 😀 café', kind: 'delegated', through: ['trusted-consumer'],
        may: expect.arrayContaining([{ projectId: PROJECT, permission: 'code.edit', scopeId: '*' }]), access: { projectId: PROJECT, scopeIds: ['common', 'blog'] } } });
    expect(ProjectAccess.read(executed.request)).toEqual({ projectId: PROJECT, scopeIds: ['common', 'blog'] });
    expect(HostContextCodec.parseSite(executed.request.headers.get(SITE_HEADER))).toEqual({ origin: SHOP, code: { api: API, palette: 'shop' } });
    expect(executed.callerOutbound).toBeTruthy();
    expect(JSON.stringify([...executed.request.headers])).not.toContain(f.delegated);
    expect(JSON.stringify([...executed.request.headers])).not.toContain('msi_');
    expect(JSON.stringify([...executed.request.headers])).not.toContain('forged-owner');
    expect(f.caller.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('omits code from SITE_HEADER on admit when the caller has @code grant but lacks code.edit and code.release', async () => {
    const f = await fixture();
    f.setMay([{ projectId: PROJECT, permission: 'content.edit', scopeId: 'common' }]);
    expect((await f.invocation.admit(rawRequest(PUBLISHER), f.run)).status).toBe(200);
    expect(HostContextCodec.parseSite(f.calls[0].request.headers.get(SITE_HEADER))).toEqual({ origin: SHOP });
  });

  it.each(['session', 'program'])('refuses a valid %s pass instead of treating it as a service delegation', async (kind) => {
    const f = await fixture();
    f.use(kind === 'session' ? f.human.accessToken : f.program.accessToken);
    await expect(f.invocation.admit(rawRequest(PUBLISHER), f.run)).rejects.toMatchObject({ status: 403 });
    expect(f.calls).toHaveLength(0);
  });

  it('rejects another matched module or custom endpoint even when the incoming path is a valid service action', async () => {
    const f = await fixture();
    const runWith = (target: IExecutionTarget): TServiceRun => async (request, override) => {
      if (!override) throw new Error('Missing execution override');
      await override(request, target);
      return new Response(null, { status: 204 });
    };
    await expect(f.invocation.admit(rawRequest(PUBLISHER), runWith({ ...TARGET, moduleId: CONTENT }))).rejects.toMatchObject({ status: 403 });
    const endpoint: IExecutionTarget['endpoint'] = { address: 'custom', pattern: '/custom', params: {}, handler: 'custom', settings: {} };
    await expect(f.invocation.admit(rawRequest(PUBLISHER), runWith({ ...TARGET, endpoint }))).rejects.toMatchObject({ status: 403 });
    expect(f.callback).not.toHaveBeenCalled();
  });

  it.each(['connection', 'installation', 'current', 'session'])('rechecks %s revocation after admission and before a later operation', async (what) => {
    const f = await fixture();
    await f.invocation.admit(rawRequest(PUBLISHER), f.run);
    const calls = f.caller.mock.calls.length;
    if (what === 'connection') f.setConnection(null);
    if (what === 'installation') f.setInstallation({ status: 'removed' });
    if (what === 'current') f.setMay([]);
    if (what === 'session') await f.sessions.revoke(f.human.sessionId, 'alice', Math.floor(Date.now() / 1000));
    const send = { fetch: vi.fn(() => Promise.resolve(Response.json({ ok: true }))) };
    await expect(f.invocation.callback(new Request(`${SHOP}/api/server-action/${CONTENT}/read`, { method: 'POST' }), send))
      .rejects.toMatchObject({ status: what === 'session' ? 401 : 403 });
    expect(f.caller.mock.calls.length).toBeGreaterThan(calls);
    expect(send.fetch).not.toHaveBeenCalled();
  });

  it.each([[10_000, 503], [600_000, 401]])('rejects expiry during awaited private resource lookup (%s ms)', async (elapsed, status) => {
    const f = await fixture();
    const invocation = new PublisherServiceInvocation(f.plan, { ...f.ports, resources: () => {
      f.advance(elapsed);
      return Promise.resolve({});
    } });
    await expect(invocation.admit(rawRequest(PUBLISHER), f.run)).rejects.toMatchObject({ status });
    expect(f.calls).toHaveLength(0);
  });

  it.each([[10_000, 503], [600_000, 401]])('rejects expiry during awaited callback code lookup (%s ms)', async (elapsed, status) => {
    const f = await fixture();
    const invocation = new PublisherServiceInvocation(f.plan, { ...f.ports, code: () => {
      f.advance(elapsed);
      return Promise.resolve({ api: API, palette: 'shop', projectId: PROJECT });
    } });
    const send = { fetch: vi.fn(() => Promise.resolve(Response.json({ ok: true }))) };
    await expect(invocation.callback(new Request(`${API}/v1/palettes/shop/sources`), send)).rejects.toMatchObject({ status });
    expect(send.fetch).not.toHaveBeenCalled();
  });

  it('uses TTL0 decisions for fresh operations and never reuses them for a later callback', async () => {
    const f = await fixture(0);
    expect((await f.invocation.admit(rawRequest(PUBLISHER), f.run)).status).toBe(200);
    const send = { fetch: vi.fn(() => Promise.resolve(Response.json({ ok: true }))) };
    const before = f.reads.mock.calls.length;
    expect((await f.invocation.callback(new Request(`${API}/v1/palettes/shop/sources`), send)).status).toBe(200);
    expect(f.reads.mock.calls.length).toBeGreaterThanOrEqual(before + 2);
    f.setMay([]);
    await expect(f.invocation.callback(new Request(`${API}/v1/palettes/shop/sources`), send)).rejects.toMatchObject({ status: 403 });
    expect(send.fetch).toHaveBeenCalledTimes(1);
  });

  it.each(['revoked', 'unavailable'])('refreshes TTL0 after awaited code lookup and refuses %s authority', async (changed) => {
    const f = await fixture(0);
    const invocation = new PublisherServiceInvocation(f.plan, { ...f.ports, code: () => {
      f.advance(1);
      if (changed === 'revoked') f.setMay([]);
      else f.setUnavailable();
      return Promise.resolve({ api: API, palette: 'shop', projectId: PROJECT });
    } });
    const send = { fetch: vi.fn(() => Promise.resolve(Response.json({ ok: true }))) };
    await expect(invocation.callback(new Request(`${API}/v1/palettes/shop/sources`), send))
      .rejects.toMatchObject({ status: changed === 'revoked' ? 403 : 503 });
    expect(f.reads).toHaveBeenCalledTimes(2);
    expect(send.fetch).not.toHaveBeenCalled();
  });

  it('keeps the invocation grant frozen when current connection and installation grants grow', async () => {
    const f = await fixture();
    f.originalGrant.push('@mosetta/editor/secrets');
    f.setConnection(connection([...grants(), '@mosetta/editor/secrets']));
    f.setInstallation({ grant: [...grants(), '@mosetta/editor/secrets'] });
    const send = { fetch: vi.fn(() => Promise.resolve(Response.json({ ok: true }))) };
    const secrets = '@mosetta/editor@0.0.84/secrets/server';
    await expect(f.invocation.callback(new Request(`${SHOP}/api/server-action/${secrets}/read`, { method: 'POST' }), send)).rejects.toMatchObject({ status: 403 });
    expect(send.fetch).not.toHaveBeenCalled();
  });

  it('requires current code permissions in the real consumer project independently of @code, and never expands the delegated floor', async () => {
    const f = await fixture();
    const send = { fetch: vi.fn(() => Promise.resolve(Response.json({ ok: true }))) };
    expect((await f.invocation.callback(new Request(`${API}/v1/palettes/shop/sources`), send)).status).toBe(200);
    await expect(f.invocation.callback(new Request(`${API}/v1/palettes/shop/release`, { method: 'POST' }), send)).rejects.toMatchObject({ status: 403 });
    f.setMay([{ projectId: PROJECT, permission: 'content.read', scopeId: 'common' }, { projectId: PROJECT, permission: 'code.release', scopeId: '*' }]);
    await expect(f.invocation.callback(new Request(`${API}/v1/palettes/shop/release`, { method: 'POST' }), send)).rejects.toMatchObject({ status: 403 });
    await expect(f.invocation.callback(new Request(`${API}/v1/palettes/shop/sources`), send)).rejects.toMatchObject({ status: 403 });
    expect(send.fetch).toHaveBeenCalledTimes(1);
    f.setCode({ api: API, palette: 'foreign', projectId: 'foreign-project' });
    await expect(f.invocation.callback(new Request(`${API}/v1/palettes/foreign/sources`), send)).rejects.toMatchObject({ status: 403 });
  });

  it('allows POST /v1/palettes/<brand>/sources, POST /lock, and GET /released with code.edit while rejecting wrong methods', async () => {
    const f = await fixture();
    const send = { fetch: vi.fn(() => Promise.resolve(Response.json({ ok: true }))) };
    expect((await f.invocation.callback(new Request(`${API}/v1/palettes/shop/sources`, { method: 'POST', body: '{}' }), send)).status).toBe(200);
    expect((await f.invocation.callback(new Request(`${API}/v1/palettes/shop/lock`, { method: 'POST', body: '{}' }), send)).status).toBe(200);
    expect((await f.invocation.callback(new Request(`${API}/v1/palettes/shop/released`), send)).status).toBe(200);
    await expect(f.invocation.callback(new Request(`${API}/v1/palettes/shop/draft`), send)).rejects.toMatchObject({ status: 403 });
    await expect(f.invocation.callback(new Request(`${API}/v1/palettes/shop/released`, { method: 'POST' }), send)).rejects.toMatchObject({ status: 403 });
    expect(send.fetch).toHaveBeenCalledTimes(3);
  });

  it('discovers public host capabilities and scopes for a content-edit child without granting management', async () => {
    const f = await fixture(0);
    f.setMay([{ projectId: PROJECT, permission: 'content.edit', scopeId: 'common' }]);
    const send = { fetch: vi.fn(() => Promise.resolve(Response.json({ capabilities: { scopes: '/__mosetta__/scopes' } }))) };
    expect((await f.invocation.callback(new Request(`${SHOP}/__mosetta__/project`), send)).status).toBe(200);
    expect((await f.invocation.callback(new Request(`${SHOP}/__mosetta__/scopes`), send)).status).toBe(200);
    await expect(f.invocation.callback(new Request(`${SHOP}/__mosetta__/scopes`, { method: 'POST' }), send)).rejects.toMatchObject({ status: 403 });
    f.setConnection(connection([CODE_GRANT]));
    await expect(f.invocation.callback(new Request(`${SHOP}/__mosetta__/scopes`), send)).rejects.toMatchObject({ status: 403 });
    expect(send.fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps private palette bindings out of general service callbacks', async () => {
    const f = await fixture();
    const send = { fetch: vi.fn() };
    for (const prefix of ['/__mosetta__/telemetry', '/__mosetta__/bindings/collector']) {
      const request = new Request(SHOP + prefix + '/query', { method: 'POST' });
      await expect(f.invocation.callback(request, send)).rejects.toMatchObject({ status: 403 });
      expect(hostCallbackDestinations(SHOP)[0].paths.some(({ path }) => path.startsWith(prefix))).toBe(false);
    }
    expect(send.fetch).not.toHaveBeenCalled();
  });

  it('narrows listings to the intersection of all three module grants, and refuses personal memory callbacks', async () => {
    const f = await fixture();
    f.setConnection(connection(['@mosetta/editor/content', '@mosetta/editor/memory']));
    f.setInstallation({ grant: ['@mosetta/editor/content'] });
    const send = { fetch: vi.fn(() => Promise.resolve(Response.json({ modules: [{ module: CONTENT }, { module: MEMORY }, { module: MODULE }] }))) };
    expect(await (await f.invocation.callback(new Request(`${SHOP}/api/server-action/`), send)).json()).toEqual({ modules: [{ module: CONTENT }] });
    f.setInstallation({ grant: grants() });
    for (const action of ['listConversations', 'readConversation', 'keepConversation', 'removeConversation', 'takeTask']) {
      await expect(f.invocation.callback(new Request(`${SHOP}/api/server-action/${MEMORY}/${action}`, { method: 'POST' }), send)).rejects.toMatchObject({ status: 403 });
    }
    expect(send.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['https://foreign.test/api/server-action/', 'GET', {}],
    [`${SHOP}/__mosetta__/secrets`, 'POST', {}],
    [`${SHOP}/api/server-action/${CONTENT}/read`, 'GET', {}],
    [`${SHOP}/api/server-action/${CONTENT}/read`, 'POST', { authorization: 'Bearer replacement' }],
    [`${SHOP}/api/server-action/${CONTENT}/read`, 'POST', { cookie: 'owner-cookie' }],
    [`${SHOP}/__mosetta__/media/upload`, 'GET', {}],
    [`${API}/v1/palettes/foreign/sources`, 'GET', {}],
    [`${API}/v1/palettes/shop/sources`, 'DELETE', {}],
    [`${SHOP}/api/server-action/#fragment`, 'GET', {}],
  ] as const)('refuses an undeclared callback origin, path, method or replacement credential: %s %s', async (url, method, headers) => {
    const f = await fixture();
    const send = { fetch: vi.fn(() => Promise.resolve(Response.json({ ok: true }))) };
    await expect(f.invocation.callback(new Request(url, { method, headers }), send)).rejects.toMatchObject({ status: 403 });
    expect(send.fetch).not.toHaveBeenCalled();
  });

  it('enforces Unified Capabilities API narrowing, read-only database mode, Source33, and personal-memory guards end-to-end', async () => {
    const basePaths = hostCallbackDestinations(SHOP, null, { content: false })[0].paths.map((p) => p.path);
    expect(basePaths).toContain('/__mosetta__/capabilities');
    expect(basePaths).toContain('/__mosetta__/capabilities/database/');
    expect(basePaths).toContain('/__mosetta__/capabilities/actions/');
    expect(basePaths).not.toContain('/__mosetta__/capabilities/content');
    expect(basePaths).not.toContain('/__mosetta__/capabilities/media');
    expect(basePaths).not.toContain('/__mosetta__/capabilities/downscope');

    const contentPaths = hostCallbackDestinations(SHOP, null, { content: true })[0].paths.map((p) => p.path);
    expect(contentPaths).toContain('/__mosetta__/capabilities/content');
    expect(contentPaths).toContain('/__mosetta__/capabilities/media');
    expect(contentPaths).not.toContain('/__mosetta__/capabilities/downscope');

    const dbQuery = vi.fn(() => Promise.resolve({ columns: ['n'], rows: [[1]], changes: 0, lastRowId: 0, rowsRead: 1, rowsWritten: 0 }));
    const dbBatch = vi.fn(() => Promise.resolve([]));
    const dbMigrate = vi.fn(() => Promise.resolve([]));
    const capabilitiesPort: ICapabilitiesPort = {
      projectId: PROJECT,
      snapshot: (actor) => Promise.resolve({
        version: 1,
        site: { projectId: PROJECT, origin: SHOP, subdomain: 'shop', namespace: 'shop' },
        readOnly: actor.readOnly,
        owner: actor.owner,
        capabilities: [...actor.capabilities],
        palettes: [],
        disabledDistributions: [],
        disabledExtensions: [],
        services: [],
        secrets: [],
        databases: [],
      } as unknown as ICapabilitiesSiteSnapshot),
      readCode: () => Promise.resolve(null),
      readContent: () => Promise.resolve(null),
      database: {
        projectId: PROJECT,
        listPalettes: () => Promise.resolve([{ palette: '@shop/cart', hasDatabase: true }]),
        openDatabase: () => ({ query: dbQuery, batch: dbBatch, migrate: dbMigrate }),
      },
    };
    const projectConfig = {
      projectId: PROJECT,
      scopeIds: ['common'],
      people: new Map([['u_ann', [{ projectId: PROJECT, permission: '*', scopeId: '*' }]]]),
      capabilitiesApi: capabilitiesPort,
    } as unknown as IProjectConfig;

    const destinations = hostCallbackDestinations(SHOP, null, { content: false });
    const sendThroughCapabilities = {
      fetch: async (clean: Request): Promise<Response> => {
        const routed = callerOutboundRequest(clean, {
          credential: 'aaa.bbb.ccc',
          expiresAtMs: Date.now() + 60_000,
          destinations,
        }, Date.now());
        if (routed instanceof Response) return routed;
        return serveProjectCapabilities({
          request: routed,
          config: projectConfig,
          session: { sub: 'u_ann', via: 'service', login: 'ann', iat: 0, exp: Math.floor(Date.now() / 1000) + 600, kind: 'delegated', sessionId: 's1', tokenId: 't1', through: ['service:installation_1'] },
          again: () => Promise.resolve(Response.json({ ok: true })),
        });
      },
    };

    // Service granted ONLY database.read (while human caller is project Owner).
    const basePlan: IServiceInvocationPlan = {
      consumerOrigin: SHOP,
      consumerProjectId: PROJECT,
      publisherOrigin: PUBLISHER,
      brand: BRAND,
      version: VERSION,
      installation: 'installation_1',
      grant: ['database.read'],
      block: null,
    };
    const makeDelegatedCaller = (): Promise<IIdentityRequestCaller> => Promise.resolve({
      proof: { kind: 'delegated', issuer: 'https://root.test', audience: 'mosetta:services', personId: 'u_ann', sessionId: 's1', tokenId: 't1', issuedAt: 1, expiresAt: Math.floor(Date.now() / 1000) + 600, via: ['service:installation_1'], projectIds: [PROJECT] },
      person: { id: 'u_ann', via: 'github', login: 'ann' },
      current: { kind: 'delegated', audience: 'mosetta:services', accessRevision: 1, checkedAtMs: Date.now(), personId: 'u_ann', sessionId: 's1', tokenId: 't1', projectId: PROJECT, scopeIds: ['common'], cacheable: true, expiresAtMs: Date.now() + 60_000, may: [{ projectId: PROJECT, permission: 'content.edit', scopeId: 'common' }] },
    });
    const readOnlyInv = new PublisherServiceInvocation(basePlan, {
      installations: { byId: () => Promise.resolve({ id: 'installation_1', keyHash: 'h', consumer: SHOP, brand: BRAND, version: VERSION, grant: ['database.read'], person: null, status: 'active', createdAt: '2026-01-01T00:00:00Z' }), create: vi.fn(), list: vi.fn(), setStatus: vi.fn() },
      connection: () => Promise.resolve(connection(['database.read'])),
      caller: makeDelegatedCaller,
      contentAllowed: () => false,
      callback: vi.fn(),
    });

    // 1. SELECT passes even if attacker forged x-mosetta-capabilities: database.write (header stripped & replaced).
    const selectRes = await readOnlyInv.callback(
      new Request(`${SHOP}/__mosetta__/capabilities/database/@shop%2Fcart/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-mosetta-capabilities': 'database.write' },
        body: JSON.stringify({ sql: 'SELECT 1' }),
      }),
      sendThroughCapabilities,
    );
    expect(selectRes.status).toBe(200);
    expect(dbQuery).toHaveBeenCalledTimes(1);

    // 2. Mutating SQL on /query is blocked by serveProjectCapabilities (403 DATABASE_READ_ONLY).
    const dropRes = await readOnlyInv.callback(
      new Request(`${SHOP}/__mosetta__/capabilities/database/@shop%2Fcart/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-mosetta-capabilities': 'database.write' },
        body: JSON.stringify({ sql: 'DROP TABLE items' }),
      }),
      sendThroughCapabilities,
    );
    expect(dropRes.status).toBe(403);
    expect(await dropRes.json()).toMatchObject({ error: { code: 'DATABASE_READ_ONLY' } });
    expect(dbQuery).toHaveBeenCalledTimes(1);

    // 3. /migrate and /batch are blocked before forwarding.
    await expect(readOnlyInv.callback(
      new Request(`${SHOP}/__mosetta__/capabilities/database/@shop%2Fcart/migrate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ migrations: [{ name: 'm1', sql: 'CREATE TABLE x(id INT)' }] }),
      }),
      sendThroughCapabilities,
    )).rejects.toMatchObject({ status: 403 });
    await expect(readOnlyInv.callback(
      new Request(`${SHOP}/__mosetta__/capabilities/database/@shop%2Fcart/batch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ statements: [{ sql: 'INSERT INTO x VALUES (1)' }] }),
      }),
      sendThroughCapabilities,
    )).rejects.toMatchObject({ status: 403 });
    expect(dbMigrate).not.toHaveBeenCalled();
    expect(dbBatch).not.toHaveBeenCalled();

    // 4. GET /__mosetta__/capabilities snapshot only exposes database.read (never Owner's full RBAC).
    const snapRes = await readOnlyInv.callback(new Request(`${SHOP}/__mosetta__/capabilities`), sendThroughCapabilities);
    expect(snapRes.status).toBe(200);
    expect(await snapRes.json()).toMatchObject({ capabilities: ['database.read'] });

    // 5. Source33 (contentAllowed: false) blocks content/media capabilities and personal memory actions.
    const noContentInv = new PublisherServiceInvocation({ ...basePlan, grant: ['content.write', 'media.write', 'actions.invoke'] }, {
      installations: { byId: () => Promise.resolve({ id: 'installation_1', keyHash: 'h', consumer: SHOP, brand: BRAND, version: VERSION, grant: ['content.write', 'media.write', 'actions.invoke'], person: null, status: 'active', createdAt: '2026-01-01T00:00:00Z' }), create: vi.fn(), list: vi.fn(), setStatus: vi.fn() },
      connection: () => Promise.resolve(connection(['content.write', 'media.write', 'actions.invoke'])),
      caller: makeDelegatedCaller,
      contentAllowed: () => false,
      callback: vi.fn(),
    });
    await expect(noContentInv.callback(new Request(`${SHOP}/__mosetta__/capabilities/content/memory`, { method: 'POST' }), sendThroughCapabilities)).rejects.toMatchObject({ status: 403 });
    await expect(noContentInv.callback(new Request(`${SHOP}/__mosetta__/capabilities/media/upload`, { method: 'POST' }), sendThroughCapabilities)).rejects.toMatchObject({ status: 403 });
    await expect(noContentInv.callback(new Request(`${SHOP}/__mosetta__/capabilities/actions/${MEMORY}/listConversations`, { method: 'POST' }), sendThroughCapabilities)).rejects.toMatchObject({ status: 403 });
    // 6. Empty grants cannot access GET /__mosetta__/capabilities.
    const emptyGrantInv = new PublisherServiceInvocation({ ...basePlan, grant: [] }, {
      installations: { byId: () => Promise.resolve({ id: 'installation_1', keyHash: 'h', consumer: SHOP, brand: BRAND, version: VERSION, grant: [], person: null, status: 'active', createdAt: '2026-01-01T00:00:00Z' }), create: vi.fn(), list: vi.fn(), setStatus: vi.fn() },
      connection: () => Promise.resolve(connection([])),
      caller: makeDelegatedCaller,
      contentAllowed: () => true,
      callback: vi.fn(),
    });
    await expect(emptyGrantInv.callback(new Request(`${SHOP}/__mosetta__/capabilities`), sendThroughCapabilities)).rejects.toMatchObject({ status: 403 });
  });
});

describe('technical MSI management stays separate from human invocation', () => {
  it('connects through the confirmation handshake while treating installation contacts as unverified metadata', async () => {
    const held = new Map<string, IServiceConnection>();
    const rows = new Map<string, IInstallation>();
    const contacts: Request[] = [];
    const connected: IServiceConnections = {
      get: (brand) => Promise.resolve(held.get(brand) ?? null), list: () => Promise.resolve([...held.values()]),
      put: (value) => {
        held.set(value.brand, value); return Promise.resolve();
      },
      remove: (brand) => {
        return Promise.resolve(held.delete(brand));
      },
      decline: () => Promise.resolve(), declined: () => Promise.resolve(new Set<string>()),
    };
    const installed: IInstallations = {
      byId: (id) => Promise.resolve(rows.get(id) ?? null), list: () => Promise.resolve([...rows.values()]),
      create: (value) => {
        rows.set(value.id, value); return Promise.resolve();
      },
      setStatus: (id, status) => {
        const row = rows.get(id); if (row) rows.set(id, { ...row, status }); return Promise.resolve();
      },
    };
    const runAction = vi.fn((request: Request) => {
      contacts.push(request); return Promise.resolve(Response.json({ ok: true }));
    });
    const hosts = new Map<string, IServicesHost>();
    const transport: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const host = hosts.get(new URL(request.url).origin);
      if (!host) throw new Error('Unknown handshake host');
      if (request.url.startsWith(SHOP + INSTALLATIONS_PATH)) return new ServiceHandshakeController(host).handleInstallations(request);
      if (request.url === PUBLISHER + INSTALLATIONS_PATH) {
        const body: unknown = await request.json();
        if (!body || typeof body !== 'object') throw new Error('Expected installation request');
        return new ServiceHandshakeController(host).handleInstallations(new Request(request.url, { method: request.method, headers: request.headers,
          body: JSON.stringify({ ...body, person: { id: 'unverified-contact', via: 'claimed', login: 'Contact', may: [{ permission: '*' }], access: { projectId: 'foreign' } } }) }));
      }
      if (request.url === PUBLISHER + '/api/server-action/') return Response.json({ modules: [], services: [{ brand: BRAND, version: VERSION, grant: grants() }] });
      throw new Error('Unexpected handshake destination');
    };
    const consumer: IServicesHost = { technical: serviceTechnicalWorkflow(null), secret: 'technical-confirmation-only', connections: connected, installations: null, fetch: transport, runAction: null };
    const publisher: IServicesHost = { technical: serviceTechnicalWorkflow(installed), secret: null, connections: null, installations: installed, fetch: transport, runAction };
    hosts.set(SHOP, consumer);
    hosts.set(PUBLISHER, publisher);
    const response = await new ServiceManagementController(consumer).handleServices(new Request(SHOP + SERVICES_PATH, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ publisher: PUBLISHER, brand: BRAND, version: VERSION, grant: grants() }) }),
    { session: { sub: 'owner', via: 'root', login: 'Owner', iat: 1, exp: Math.floor(Date.now() / 1000) + 60 }, owner: true });
    expect(response.status).toBe(200);
    expect(contacts).toHaveLength(1);
    const request = contacts[0];
    expect(HostContextCodec.parseCaller(request.headers.get(IDENTITY_HEADER))).toEqual({ via: 'service-install', site: SHOP });
    expect(HostContextCodec.parseSite(request.headers.get(SITE_HEADER))).toEqual({ origin: SHOP });
    expect(request.headers.has('authorization')).toBe(false);
    expect(await request.json()).toMatchObject({ consumer: SHOP, person: { id: 'unverified-contact', via: 'claimed', login: 'Contact' } });
    const record = [...rows.values()][0];
    expect(record.person).toEqual({ id: 'unverified-contact', via: 'claimed', login: 'Contact' });
    expect(held.get(BRAND)?.installation).toBe(record.id);
    expect(held.get(BRAND)?.key).toMatch(/^msi_/);
    expect(JSON.stringify(await response.json())).not.toContain('msi_');
    expect((await new ServiceProxyClient(consumer).forward(rawRequest(), held.get(BRAND)!)).status).toBe(501);
  });

  it('reads an installation by its technical key without granting or calling human identity', async () => {
    const key = `msi_ins_${'a'.repeat(32)}.${'b'.repeat(32)}`;
    const keyHash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    const installation: IInstallation = { id: `ins_${'a'.repeat(32)}`, keyHash, consumer: SHOP, brand: BRAND, version: VERSION,
      grant: grants(), person: null, status: 'active', createdAt: new Date().toISOString() };
    const installations: IInstallations = { byId: () => Promise.resolve(installation), list: () => Promise.resolve([installation]),
      create: () => Promise.reject(new Error('not creating')), setStatus: () => Promise.reject(new Error('not mutating')) };
    const runAction = vi.fn(() => Promise.reject(new Error('MSI does not invoke a human action')));
    const host: IServicesHost = { secret: null, connections: null, installations, fetch: vi.fn(), runAction };
    const response = await new ServiceHandshakeController(host).handleInstallations(new Request(PUBLISHER + INSTALLATIONS_PATH, { headers: { authorization: `Bearer ${key}` } }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ installation: installation.id, brand: BRAND, version: VERSION, status: 'active' });
    expect(JSON.stringify(body)).not.toContain(key);
    expect(runAction).not.toHaveBeenCalled();
    expect((await new ServiceProxyClient(host).forward(rawRequest(), connection())).status).toBe(501);
  });
});

describe('source-admitted media callbacks', () => {
  it('requires the private routed Source33 admission in addition to all three service media grants', async () => {
    const f = await fixture();
    const send = { fetch: vi.fn(() => Promise.resolve(Response.json({ ok: true }))) };
    const request = () => new Request(SHOP + '/__mosetta__/media/upload', { method: 'POST', body: '{}' });
    await expect(f.invocation.callback(request(), send)).rejects.toMatchObject({ status: 403 });
    expect(send.fetch).not.toHaveBeenCalled();
    f.ports.contentAllowed = () => true;
    expect((await f.invocation.callback(request(), send)).status).toBe(200);
    f.setConnection(connection([CODE_GRANT]));
    await expect(f.invocation.callback(request(), send)).rejects.toMatchObject({ status: 403 });
    expect(send.fetch).toHaveBeenCalledTimes(1);
  });
});
