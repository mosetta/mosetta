import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { AccessKeyRepository, AccessPassPolicy, AccessPassVerifier, CurrentIdentity, CurrentProjectAccess, IdentityDelegation,
  IdentityError, IdentityService, IdentitySessionManager, MemoryIdentitySessions } from '../../identity/src/identity';
import { MemoryRegistry } from '../../tenancy/src/tenancy';
import { SITE_PERMISSIONS } from '../../content/src/permissionCatalogue';
import { AccessPolicy, RolePolicy } from '../../server-action/src/access/access';
import { IDENTITY_HEADER, SITE_HEADER } from '../../server-action/src/core/core';
import type { ICallerFetch } from '../../server-action/src/core/core';
import type { IExecutionTarget, IRequestExecution } from '../../server/src/FactoryGate';
import { IdentityReplies } from '../../auth-service/src/consumerEntry';
import type { IIdentityServiceBinding } from '../../auth-service/src/consumerEntry';
import { identityConsumerOf } from '../../auth-service/src/consumerEntry';
import { hostExecutionOf } from '../../host-platform/src/host';
import { DOMAINS_PATH } from '../../host-platform/src/platform';
import type { IHostCallbackIdentity } from '../../host-platform/src/host';
import { callerOutboundRequest } from '../../host-platform/src/host';
import type { ICallerOutboundProps } from '../../host-platform/src/host';

const SITE = 'https://shop.test';
const API = 'https://api.test';
const MODULE = '@mosetta/editor@0.0.84/content/server';
const READ = '/api/server-action/' + MODULE + '/readPage';
const TARGET: IExecutionTarget = { moduleId: MODULE, source: { store: 'provider-private', path: 'content.server.js' }, endpoint: null };
const policy = new AccessPassPolicy({ issuer: 'https://root.test', audience: 'mosetta:host-execution', ttlSeconds: 60 });
let keys: AccessKeyRepository;
beforeAll(async () => {
  keys = new AccessKeyRepository({ keys: [{ ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'host-execution-review' }] }, 'host-execution-review');
});
afterEach(() => vi.restoreAllMocks());

/** Real Root and role state; only the private native Fetcher construction is represented in-process. */
async function fixture(options: { ttlMs?: number; anonymous?: boolean; sameOriginCode?: boolean } = {}) {
  let time = Math.floor(Date.now() / 1000) * 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => time);
  const seconds = () => Math.floor(time / 1000);
  const registry = new MemoryRegistry();
  const alice = await registry.signIn({ issuer: 'https://oidc.test', subject: 'alice', login: 'Alice' });
  const bob = await registry.signIn({ issuer: 'https://oidc.test', subject: 'bob', login: 'Bob' });
  await registry.setProjectLimit(alice, 5);
  const made = await registry.create({ subdomain: 'shop', owner: alice, status: 'active' });
  if (!made.ok) throw new Error(made.message);
  const project = made.project;
  const scope = await registry.createScope(project.id, { title: 'Blog' });
  if (!scope.ok) throw new Error(scope.code);
  const blog = scope.scope.id;
  const state = await registry.roleState(project.id);
  if (!state) throw new Error('Missing role state');
  const added = await registry.changeRoles(project.id, state.revision, { userId: alice.id }, { do: 'assign', userId: bob.id, roleId: 'owner' }, SITE_PERMISSIONS);
  if (!added.ok) throw new Error(added.code);
  const sessions = new MemoryIdentitySessions();
  const manager = new IdentitySessionManager(policy, keys, sessions, seconds);
  const parent = options.anonymous ? null : await manager.open({ personId: alice.id, kind: 'program', label: 'Limited programme', grant: {
    id: crypto.randomUUID(), ceiling: [{ projectId: project.id, permission: 'content.read', scopeId: blog }, { projectId: project.id, permission: 'code.edit', scopeId: '*' }],
  } });
  const verifier = new AccessPassVerifier(policy, keys, seconds);
  let unavailable = false;
  const sourceReads = vi.fn(async (personId: string, projectId: string) => {
    if (unavailable) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const current = await registry.roleState(projectId);
    if (!current) throw new IdentityError('FORBIDDEN');
    const may = new RolePolicy(projectId, current.roles, current.scopeIds, SITE_PERMISSIONS)
      .expand(current.members.filter((member) => member.userId === personId).map(({ roleId }) => ({ roleId })));
    return { projectId, accessRevision: current.revision, scopeIds: current.scopeIds, may, operations: SITE_PERMISSIONS,
      checkedAtMs: time, expiresAtMs: time + 60_000 };
  });
  const ttlMs = options.ttlMs ?? 100;
  const current = new CurrentProjectAccess(sessions, sessions, { read: sourceReads }, () => time, ttlMs);
  const identity = new CurrentIdentity(sessions, sessions, () => time);
  const service = new IdentityService(keys, verifier, identity, current, manager, {
    person: (id) => Promise.resolve([alice, bob].find((person) => person.id === id) ?? null),
  });
  const delegation = new IdentityDelegation(policy, keys, verifier, identity, current, { read: sourceReads }, sessions, seconds);
  const unsupported = () => Promise.reject(new Error('No browser or legacy identity fallback in this fixture'));
  const binding: IIdentityServiceBinding = {
    publicKeys: () => Promise.resolve({ ok: true, value: service.jwks() }),
    current: (token, projectId, fresh) => IdentityReplies.capture(() => service.current(token, projectId, { fresh })),
    profile: (token) => IdentityReplies.capture(() => service.profile(token)),
    delegate: (token, selection) => IdentityReplies.capture(() => delegation.issue(token, selection)),
    browserAccess: unsupported, refresh: unsupported, redeemBrowser: unsupported, prepareBrowser: unsupported,
    completeBrowser: unsupported, revokeBrowser: unsupported,
  };
  const env = { IDENTITY_ISSUER: policy.issuer, IDENTITY_AUDIENCE: policy.audience, AUTHORIZATION_TTL_MS: String(ttlMs), IDENTITY_AUTHORITY: binding };
  const original = new Request(SITE + READ, { headers: { ...(parent ? { authorization: 'Bearer ' + parent.accessToken } : {}), cookie: 'owner-cookie=must-not-be-selected' } });
  const client = identityConsumerOf(env);
  let beforeDelegate: (() => Promise<void>) | null = null;
  let replyDelay = 0;
  const caller = vi.fn(() => client.caller(original, project.id, { fresh: true }));
  const delegate = vi.fn(async (selection: Parameters<IHostCallbackIdentity['delegate']>[0]) => {
    if (beforeDelegate) await beforeDelegate();
    const child = await client.delegate(original, selection);
    time += replyDelay;
    return child;
  });
  const identityPort: IHostCallbackIdentity = { callbackCaller: caller, delegate };
  const captured: ICallerOutboundProps[] = [];
  const received: Request[] = [];
  const target = async (request: Request): Promise<Response> => {
    received.push(request);
    if (new URL(request.url).pathname === '/__mosetta__/project') return Response.json({ anonymous: !request.headers.has('authorization'),
      clientAddress: request.headers.get('cf-connecting-ip') });
    try {
      const resolved = await identityConsumerOf(env).caller(request, project.id);
      if (!resolved) throw new IdentityError('INVALID_PASS');
      const code = new URL(request.url).pathname.startsWith('/v1/');
      if (!new AccessPolicy(project.id, resolved.current.scopeIds).can(resolved.current, code ? 'code.edit' : 'content.read', code ? '*' : blog)) throw new IdentityError('FORBIDDEN');
      return Response.json({ personId: resolved.person.id, projectId: resolved.current.projectId, tokenId: resolved.proof.tokenId,
        kind: resolved.proof.kind, through: resolved.proof.via, may: resolved.current.may });
    } catch (error) {
      if (!(error instanceof IdentityError)) throw error;
      return Response.json({ error: { code: error.code } }, { status: error.status });
    }
  };
  const create = vi.fn(({ props }: { props: ICallerOutboundProps }): ICallerFetch => {
    captured.push(props);
    return { fetch: async (request) => {
      const inward = callerOutboundRequest(request, props, time);
      return inward instanceof Response ? inward : target(inward);
    } };
  });
  const ctx = { exports: { CallerOutbound: create } };
  const config = { projectId: project.id, siteCode: { api: options.sameOriginCode ? SITE : API, palette: project.namespace } };
  const admitted = () => new Request(SITE + READ, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '2001:db8::7' },
    body: '{"projectId":"foreign-project","scopeId":"common","role":"Owner"}' });
  const execute = async (request = admitted()) => {
    const result = await hostExecutionOf(identityPort, config, ctx)(request, TARGET);
    if (result instanceof Response) throw new Error('Expected request execution');
    return result;
  };
  const removeAlice = async () => {
    const state = await registry.roleState(project.id);
    if (!state) throw new Error('Missing role state');
    const removed = await registry.changeRoles(project.id, state.revision, { userId: bob.id }, { do: 'remove-member', userId: alice.id }, SITE_PERMISSIONS);
    if (!removed.ok) throw new Error(removed.code);
  };
  return { project, blog, registry, sessions, parent, verifier, service, original, sourceReads, caller, delegate, identityPort,
    captured, received, create, ctx, config, admitted, execute, removeAlice,
    unavailable: () => {
      unavailable = true;
    }, available: () => {
      unavailable = false;
    },
    advance: (ms: number) => {
      time += ms;
    }, now: () => time,
    beforeDelegate: (work: () => Promise<void>) => {
      beforeDelegate = work;
    }, delayReply: (ms: number) => {
      replyDelay = ms;
    } };
}

function callbackOf(execution: IRequestExecution): ICallerFetch {
  if (!execution.callerOutbound) throw new Error('Expected private callback Fetcher');
  return execution.callerOutbound;
}

describe('host execution callback authority', () => {
  it.each(['anonymous', 'revoked', 'member'])('binds local administration only to a current caller (%s)', async (kind) => {
    const f = await fixture({ anonymous: kind === 'anonymous', ttlMs: 0 });
    if (kind === 'revoked') await f.removeAlice();
    const execute = hostExecutionOf(f.identityPort, f.config, f.ctx);
    const result = await execute(f.admitted(), { ...TARGET, capabilities: ['admin.api'] });
    if (kind === 'member') {
      expect(result).toHaveProperty('callerOutbound');
      expect(f.captured[0]).toMatchObject({ localOnly: true, credential: expect.any(String) });
      expect(f.delegate).toHaveBeenCalledTimes(1);
    } else {
      expect(result).toMatchObject({ status: 403 });
      expect(f.create).not.toHaveBeenCalled();
      expect(f.delegate).not.toHaveBeenCalled();
    }
  });

  it('grants the exact custom-domain method to an admitted domains action on a supporting host', async () => {
    const f = await fixture();
    const bind = vi.fn().mockResolvedValue({ slot: 'content', seal: {}, admission: {} });
    const execute = hostExecutionOf(f.identityPort, { ...f.config, domainsAvailable: true, contentSourcePolicy: { bind } }, f.ctx);
    const methodByAction = { listProjectDomains: 'GET', addProjectDomain: 'POST', verifyProjectDomain: 'PUT', removeProjectDomain: 'DELETE' };
    for (const [actionName, method] of Object.entries(methodByAction)) {
      await execute(f.admitted(), { ...TARGET, actionName, capabilities: ['actions.invoke'] });
      const paths = f.captured.at(-1)?.destinations[0].paths;
      expect(paths?.filter(({ path }) => path === DOMAINS_PATH)).toEqual([{ path: DOMAINS_PATH, methods: [method] }]);
    }
    await execute(f.admitted(), { ...TARGET, actionName: 'readPage', capabilities: ['actions.invoke'] });
    expect(f.captured.at(-1)?.destinations[0].paths.some(({ path }) => path === DOMAINS_PATH)).toBe(false);
    bind.mockResolvedValue(null);
    await execute(f.admitted(), { ...TARGET, actionName: 'addProjectDomain', capabilities: ['actions.invoke'] });
    expect(f.captured.at(-1)?.destinations[0].paths.some(({ path }) => path === DOMAINS_PATH)).toBe(false);
  });

  it('freezes a finite child from the selected programme in the actual project instead of reopening Owner rights', async () => {
    const f = await fixture();
    const request = f.admitted();
    const execution = await f.execute(request);
    expect(execution.request).toBe(request);
    expect(await execution.request.json()).toEqual({ projectId: 'foreign-project', scopeId: 'common', role: 'Owner' });
    expect(f.delegate).toHaveBeenCalledWith({ via: 'tile:' + MODULE, projects: [{ projectId: f.project.id }] });
    const props = f.captured[0];
    if (!props.credential || !f.parent) throw new Error('Expected selected programme and child');
    const parent = await f.verifier.verify(f.parent.accessToken);
    const child = await f.verifier.verify(props.credential);
    expect(child).toMatchObject({ kind: 'delegated', personId: parent.personId, parentTokenId: parent.tokenId, via: ['tile:' + MODULE] });
    expect(props.credential).not.toBe(f.parent.accessToken);
    expect(props.expiresAtMs).toBe(child.expiresAt * 1000);
    const newScope = await f.registry.createScope(f.project.id, { title: 'Later area' });
    if (!newScope.ok) throw new Error(newScope.code);
    const current = await f.service.current(props.credential, f.project.id, { fresh: true });
    expect(current.may).toEqual(expect.arrayContaining([
      { projectId: f.project.id, permission: 'content.read', scopeId: f.blog }, { projectId: f.project.id, permission: 'code.edit', scopeId: '*' },
    ]));
    const policy = new AccessPolicy(f.project.id, current.scopeIds);
    expect(policy.can(current, 'content.read', 'common')).toBe(false);
    expect(policy.can(current, 'content.read', newScope.scope.id)).toBe(false);
    expect(policy.can(current, 'content.publish', f.blog)).toBe(false);
    expect(current.may.some((one) => one.permission === '*')).toBe(false);
  });

  it('refreshes target current after its original TTL, fails closed on outage and never renews the child deadline', async () => {
    const f = await fixture();
    const callback = callbackOf(await f.execute());
    const original = f.captured[0];
    expect((await callback.fetch(new Request(SITE + READ, { method: 'POST' }))).status).toBe(200);
    f.unavailable();
    f.advance(100);
    expect((await callback.fetch(new Request(SITE + READ, { method: 'POST' }))).status).toBe(503);
    f.available();
    expect((await callback.fetch(new Request(SITE + READ, { method: 'POST' }))).status).toBe(200);
    const reads = f.sourceReads.mock.calls.length;
    if (original.expiresAtMs === null) throw new Error('Expected child deadline');
    f.advance(original.expiresAtMs - f.now());
    await expect(callback.fetch(new Request(SITE + READ, { method: 'POST' }))).rejects.toMatchObject({ status: 401 });
    expect(f.sourceReads).toHaveBeenCalledTimes(reads);
    expect(f.captured[0].expiresAtMs).toBe(original.expiresAtMs);
  });

  it('supports TTL0 without retaining a current decision for the next protected callback', async () => {
    const f = await fixture({ ttlMs: 0 });
    const callback = callbackOf(await f.execute());
    expect((await callback.fetch(new Request(SITE + READ, { method: 'POST' }))).status).toBe(200);
    await f.removeAlice();
    expect((await callback.fetch(new Request(SITE + READ, { method: 'POST' }))).status).toBe(403);
    expect(f.delegate).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403, 503])('propagates Root delegation failure%s without falling back to an anonymous capability', async (status) => {
    const f = await fixture();
    f.beforeDelegate(async () => {
      if (status === 401 && f.parent) await f.sessions.revoke(f.parent.sessionId, (await f.verifier.verify(f.parent.accessToken)).personId, Math.floor(f.now() / 1000));
      if (status === 403) await f.removeAlice();
      if (status === 503) f.unavailable();
    });
    await expect(f.execute()).rejects.toMatchObject({ status });
    expect(f.create).not.toHaveBeenCalled();
  });

  it.each(['anonymous', 'empty floor'])('provides only anonymous callbacks for %s, even with an Owner-looking module header', async (kind) => {
    const f = await fixture({ anonymous: kind === 'anonymous', ttlMs: 0 });
    if (kind === 'empty floor') await f.removeAlice();
    const callback = callbackOf(await f.execute());
    expect(f.delegate).not.toHaveBeenCalled();
    expect(f.captured[0]).toMatchObject({ credential: null, expiresAtMs: null });
    const request = new Request(SITE + '/__mosetta__/project', { headers: { [IDENTITY_HEADER]: '{"id":"owner","kind":"session","may":[{"permission":"*"}]}',
      [SITE_HEADER]: 'forged-owner-site', 'cf-connecting-ip': '192.0.2.99' } });
    expect(await (await callback.fetch(request)).json()).toEqual({ anonymous: true, clientAddress: '2001:db8::7' });
    expect(f.received[0].headers.has(IDENTITY_HEADER)).toBe(false);
    expect(f.received[0].headers.has(SITE_HEADER)).toBe(false);
    expect((await callback.fetch(new Request(SITE + READ, { method: 'POST' }))).status).toBe(401);
  });

  it('uses only host-owned routing and client address while keeping body, method and redirect mode intact', async () => {
    const f = await fixture({ sameOriginCode: true });
    const callback = callbackOf(await f.execute());
    const request = new Request(SITE + READ + '?revision=7', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.99',
      [IDENTITY_HEADER]: 'forged-owner', [SITE_HEADER]: 'foreign-site' }, body: '{"projectId":"foreign","marker":"intact"}', redirect: 'follow' });
    expect((await callback.fetch(request)).status).toBe(200);
    const forwarded = f.received[0];
    expect(await forwarded.json()).toEqual({ projectId: 'foreign', marker: 'intact' });
    expect(forwarded.url).toBe(SITE + READ + '?revision=7');
    expect(forwarded.method).toBe('POST');
    expect(forwarded.redirect).toBe('manual');
    expect(forwarded.headers.get('cf-connecting-ip')).toBe('2001:db8::7');
    expect(forwarded.headers.get('authorization')).toBe('Bearer ' + f.captured[0].credential);
    expect(forwarded.headers.has(IDENTITY_HEADER)).toBe(false);
    expect(forwarded.headers.has(SITE_HEADER)).toBe(false);
    expect((await callback.fetch(new Request(SITE + '/v1/palettes/shop/sources'))).status).toBe(200);
    for (const [url, method, headers] of [
      [SITE + '/v1/palettes/foreign/sources', 'GET', {}], [SITE + '/v1/palettes/shop-extra/sources', 'GET', {}],
      [SITE + '/__mosetta__/secrets', 'GET', {}], ['https://foreign.test' + READ, 'POST', {}],
      [SITE + READ, 'POST', { authorization: '' }], [SITE + READ, 'POST', { cookie: '' }],
    ] as const) await expect(callback.fetch(new Request(url, { method, headers }))).rejects.toMatchObject({ status: 403 });
    expect(f.received).toHaveLength(2);
  });

  it('does not manufacture callback authority without a native entrypoint and performs no identity I/O', async () => {
    const callbackCaller = vi.fn(() => Promise.reject(new Error('No identity lookup is needed')));
    const delegate = vi.fn(() => Promise.reject(new Error('No delegation is needed')));
    const request = new Request(SITE + READ, { method: 'POST', body: '{}' });
    for (const ctx of [undefined, { exports: {} }, { exports: { CallerOutbound: { fetch: () => new Response() } } }]) {
      const execution = await hostExecutionOf({ callbackCaller, delegate }, {}, ctx)(request, TARGET);
      expect(execution).toEqual({ request, callerOutbound: null });
    }
    expect(callbackCaller).not.toHaveBeenCalled();
    expect(delegate).not.toHaveBeenCalled();
  });

  it('refuses a host config whose project differs from the real caller before creating any callback', async () => {
    const f = await fixture();
    await expect(hostExecutionOf(f.identityPort, { ...f.config, projectId: 'foreign-project' }, f.ctx)(f.admitted(), TARGET))
      .rejects.toMatchObject({ status: 500 });
    expect(f.delegate).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
  });

  it('preserves a child deadline even when the delegation reply arrives after it expired', async () => {
    const f = await fixture();
    f.delayReply(60_000);
    const callback = callbackOf(await f.execute());
    const deadline = f.captured[0].expiresAtMs;
    expect(deadline).toBe(f.now());
    const reads = f.sourceReads.mock.calls.length;
    await expect(callback.fetch(new Request(SITE + READ, { method: 'POST' }))).rejects.toMatchObject({ status: 401 });
    expect(f.sourceReads).toHaveBeenCalledTimes(reads);
  });
});

it('keeps the admitted database mode on telemetry actions with a caller fetcher', async () => {
  const f = await fixture();
  const query = vi.fn(() => Promise.resolve({ rows: [] }));
  const migrate = vi.fn(() => Promise.resolve([]));
  const databaseGrant = vi.fn(() => () => ({ query, migrate }));
  const execute = hostExecutionOf(f.identityPort, {
    ...f.config, databaseGrant,
    paletteService: {
      palette: '@mosetta/telemetry', alias: 'collector', endpoint: 'https://sink.test/v1/palette',
      header: 'x-test', secret: 'fixture',
    },
  }, f.ctx);
  const action = async (capabilities: IExecutionTarget['capabilities']) => {
    const result = await execute(f.admitted(), {
      ...TARGET, moduleId: '@mosetta/telemetry@0.1.4/telemetryWorkspace/server', capabilities,
    });
    if (result instanceof Response) throw new Error('Expected a telemetry execution');
    expect(result.callerOutbound).toBeTruthy();
    return result;
  };
  const read = await action(['actions.invoke', 'database.read']);
  const db = read.database?.() as { query(sql: string): Promise<unknown>; migrate(items: unknown[]): Promise<unknown> };
  await db.query('SELECT 1');
  await expect(db.query('DELETE FROM records')).rejects.toMatchObject({ appErrorType: 'DATABASE_READ_ONLY' });
  await expect(db.migrate([])).rejects.toMatchObject({ appErrorType: 'DATABASE_READ_ONLY' });
  expect(query).toHaveBeenCalledTimes(1);
  expect(migrate).not.toHaveBeenCalled();
  expect((await action(['actions.invoke'])).database).toBeNull();
  expect(databaseGrant).toHaveBeenCalledTimes(1);
  const write = await action(['actions.invoke', 'database.write']);
  expect(write.database?.()).toMatchObject({ query, migrate });
  expect(databaseGrant).toHaveBeenCalledTimes(2);
});
