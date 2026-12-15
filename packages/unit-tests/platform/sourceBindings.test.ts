import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { AccessKeyRepository, AccessPassPolicy, AccessPassVerifier, CurrentIdentity, CurrentProjectAccess,
  IdentityError, IdentityService, IdentitySessionManager, MemoryIdentitySessions } from '../../identity/src/identity';
import { SITE_PERMISSIONS } from '../../content/src/permissionCatalogue';
import { BROWSER_SESSION_COOKIE, IDENTITY_HEADER } from '../../server-action/src/core/core';
import type { ICallerFetch } from '../../server-action/src/core/core';
import type { IExecutionTarget, IRequestExecution } from '../../server/src/FactoryGate';
import { sriOf } from '../../server/src/factory/shared';
import { IdentityHostAccess } from '../../auth-service/src/consumerEntry';
import { IdentityReplies } from '../../auth-service/src/consumerEntry';
import type { IIdentityServiceBinding } from '../../auth-service/src/consumerEntry';
import { PersonalMemoryReleases } from '../../host-platform/src/bridges';
import { admissionForSource, sourceBindingsOf } from '../../host-platform/src/bridges';
import type { IRootSourceInvocationProps } from '../../host-platform/src/bridges';

const SITE = 'https://site.test';
const PROJECT = 'actual-cabinet-project';
const MODULE = '@mosetta/platform@0.0.1/projects/server';
const PATH = '@mosetta/platform@0.0.1/projects/projects.server.mjs';
const SOURCE = 'https://trusted.test/private/' + PATH;
const COOKIE = 'a'.repeat(43);
const policy = new AccessPassPolicy({ issuer: 'https://root.test', audience: 'mosetta:source-bindings', ttlSeconds: 60 });
let keys: AccessKeyRepository;
beforeAll(async () => {
  keys = new AccessKeyRepository({ keys: [{ ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'source-bindings' }] }, 'source-bindings');
});
afterEach(() => vi.restoreAllMocks());

async function fixture(kind: 'session' | 'program' | 'anonymous' = 'session', headers: Record<string, string> = {}) {
  const sessions = new MemoryIdentitySessions();
  const manager = new IdentitySessionManager(policy, keys, sessions);
  const verifier = new AccessPassVerifier(policy, keys);
  const current = new CurrentProjectAccess(sessions, sessions, { read: (_personId, projectId) => Promise.resolve({ projectId,
    accessRevision: 1, scopeIds: ['common'], may: [{ projectId, permission: '*', scopeId: '*' }], operations: SITE_PERMISSIONS,
    checkedAtMs: Date.now(), expiresAtMs: Date.now() + 10_000 }) });
  const service = new IdentityService(keys, verifier, new CurrentIdentity(sessions, sessions), current, manager,
    { person: (id) => Promise.resolve({ id, login: 'Alice', via: 'oidc' }) });
  const human = await manager.open({ personId: 'alice', kind: 'session', label: 'Browser' });
  const program = await manager.open({ personId: 'alice', kind: 'program', label: 'Limited program', grant: {
    id: crypto.randomUUID(), ceiling: [{ projectId: PROJECT, permission: 'content.read', scopeId: 'common' }],
  } });
  const selected = kind === 'program' ? program : human;
  let unavailable = false;
  const profile = vi.fn((token: string) => IdentityReplies.capture(async () => {
    if (unavailable) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return service.profile(token);
  }));
  const currentCall = vi.fn((token: string, projectId: string, fresh: boolean) => IdentityReplies.capture(() => service.current(token, projectId, { fresh })));
  const browserAccess = vi.fn((_origin: string, cookie: string) => cookie === COOKIE
    ? Promise.resolve({ ok: true as const, value: human.accessToken }) : Promise.reject(new Error('Unknown browser cookie')));
  const unsupported = () => Promise.reject(new Error('Unused identity operation'));
  const authority: IIdentityServiceBinding = { publicKeys: () => Promise.resolve({ ok: true, value: service.jwks() }),
    current: currentCall, profile, browserAccess, delegate: unsupported, refresh: unsupported, redeemBrowser: unsupported,
    prepareBrowser: unsupported, completeBrowser: unsupported, revokeBrowser: unsupported };
  const env = { IDENTITY_ISSUER: policy.issuer, IDENTITY_AUDIENCE: policy.audience, IDENTITY_AUTHORITY: authority };
  const incoming = new Request(SITE + '/workbench', { headers: {
    ...(kind === 'anonymous' ? {} : { authorization: 'Bearer ' + selected.accessToken }),
    cookie: BROWSER_SESSION_COOKIE + '=' + COOKIE, origin: SITE, ...headers,
  } });
  const identity = new IdentityHostAccess(incoming, PROJECT, env, { editPages: ['/workbench'] });
  const integrity = await sriOf('trusted released server monolith');
  const target: IExecutionTarget = { moduleId: MODULE, source: { store: 'provider-private', path: PATH, integrity }, endpoint: null, sourceUrl: SOURCE };
  const release = new PersonalMemoryReleases([{ moduleId: MODULE, path: PATH, integrity, sourceUrl: SOURCE }]);
  let active = release;
  const personal: IRootSourceInvocationProps[] = [];
  const platform: IRootSourceInvocationProps[] = [];
  const create = (records: IRootSourceInvocationProps[]) => ({ props }: { props: IRootSourceInvocationProps }): ICallerFetch => {
    records.push(props); return { fetch: () => Promise.resolve(Response.json({ personId: props.personId, projectId: props.projectId })) };
  };
  const ctx = { exports: { PersonalMemory: create(personal), PlatformControl: create(platform) } };
  const request = () => new Request(SITE + `/api/server-action/${MODULE}/create`, { method: 'POST', headers: { [IDENTITY_HEADER]: '{"id":"owner","kind":"session"}', 'cf-connecting-ip': '2001:db8::7' },
    body: '{"projectId":"foreign-project","personId":"owner","namespace":"@mosetta/editor"}' });
  const run = async (chosen = target): Promise<IRequestExecution> => {
    const execution = await sourceBindingsOf(identity, PROJECT, { personal: () => active, platform: () => active }, ctx)(request(), chosen);
    if (execution instanceof Response) throw new Error('Expected execution bindings');
    return execution;
  };
  return { sessions, service, verifier, human, program, selected, profile, currentCall, browserAccess, incoming, identity, target, release, personal, platform, ctx, request, run,
    disable: () => {
      active = new PersonalMemoryReleases([]);
    }, unavailable: () => {
      unavailable = true;
    }, env };
}

describe('Root source-qualified invocation ports', () => {
  it('binds the same actual signed session privately while ignoring namespace/subject/body claims and project roles', async () => {
    const f = await fixture();
    const result = await f.run();
    expect(result.personal).toBeTruthy();
    expect(result.platform).toBeTruthy();
    expect(f.personal[0]).toMatchObject({ credential: f.human.accessToken, projectId: PROJECT, personId: 'alice', clientAddress: '2001:db8::7' });
    expect(f.platform[0].credential).toBe(f.human.accessToken);
    expect(f.personal[0].expiresAtMs).toBe((await f.verifier.verify(f.human.accessToken)).expiresAt * 1000);
    expect(f.personal[0].admission.sourceUrl).toBe(SOURCE);
    expect(f.currentCall).not.toHaveBeenCalled();
    expect(result.request.headers.has('authorization')).toBe(false);
    expect(await result.request.json()).toEqual({ projectId: 'foreign-project', personId: 'owner', namespace: '@mosetta/editor' });
  });

  it('preserves a programme kind and parent floor for platform controllers and never supplies it to personal memory', async () => {
    const f = await fixture('program');
    const result = await f.run();
    expect(result.personal).toBeNull();
    expect(result.platform).toBeTruthy();
    expect(f.platform[0].credential).toBe(f.program.accessToken);
    expect((await f.verifier.verify(f.platform[0].credential)).kind).toBe('program');
    expect((await f.service.current(f.platform[0].credential, PROJECT, { fresh: true })).may)
      .toEqual([{ projectId: PROJECT, permission: 'content.read', scopeId: 'common' }]);
    expect(f.browserAccess).not.toHaveBeenCalled();
  });

  it('does not create identity I/O or ports for unqualified source tuples, absent native exports or absent policy', async () => {
    const f = await fixture();
    for (const target of [
      { ...f.target, sourceUrl: 'https://foreign.test/' + PATH },
      { ...f.target, sourceUrl: null },
      { ...f.target, source: { ...f.target.source, integrity: undefined } },
      { ...f.target, source: { ...f.target.source, provider: 'foreign' } },
    ]) expect(await f.run(target)).toMatchObject({ personal: null, platform: null });
    expect(await sourceBindingsOf(f.identity, PROJECT, {}, f.ctx)(f.request(), f.target)).toMatchObject({ personal: null, platform: null });
    expect(await sourceBindingsOf(f.identity, PROJECT, { personal: () => f.release }, undefined)(f.request(), f.target)).toMatchObject({ personal: null, platform: null });
    expect(f.profile).not.toHaveBeenCalled();
    expect(f.currentCall).not.toHaveBeenCalled();
  });

  it('provides finite source admission for a protected content callback path without granting a native slot or trusting metadata', async () => {
    const f = await fixture('program');
    expect(admissionForSource(f.target, () => f.release)).toMatchObject({ moduleId: MODULE, sourceUrl: SOURCE, mode: 'release' });
    expect(admissionForSource({ ...f.target, sourceUrl: null }, () => f.release)).toBeNull();
    expect(admissionForSource({ ...f.target, sourceUrl: 'https://foreign.test/' + PATH }, () => f.release)).toBeNull();
    expect(admissionForSource(f.target)).toBeNull();
    expect(f.profile).not.toHaveBeenCalled();
    expect(f.personal).toHaveLength(0);
    expect(f.platform).toHaveLength(0);
  });

  it('never converts invalid explicit credentials or an unavailable Root into browser/anonymous fallback', async () => {
    const invalid = await fixture('program', { authorization: 'Bearer mst_legacy' });
    await expect(invalid.run()).rejects.toMatchObject({ status: 401 });
    expect(invalid.browserAccess).not.toHaveBeenCalled();
    expect(invalid.platform).toHaveLength(0);
    const unavailable = await fixture('session');
    unavailable.unavailable();
    await expect(unavailable.run()).rejects.toMatchObject({ status: 503 });
    expect(unavailable.personal).toHaveLength(0);
  });

  it('refreshes global identity on every new binding and refuses a revoked session after a successful first binding', async () => {
    const f = await fixture();
    await f.run();
    const profiles = f.profile.mock.calls.length;
    await f.sessions.revoke(f.human.sessionId, 'alice', Math.floor(Date.now() / 1000));
    await expect(f.run()).rejects.toMatchObject({ status: 401 });
    expect(f.profile.mock.calls.length).toBeGreaterThan(profiles);
    expect(f.personal).toHaveLength(1);
  });

  it('rechecks release policy after awaited identity resolution before creating a native capability', async () => {
    const f = await fixture();
    const original = f.identity.bindInvocation.bind(f.identity);
    vi.spyOn(f.identity, 'bindInvocation').mockImplementation((create) => original((selected) => {
      f.disable(); return create(selected);
    }));
    await expect(f.run()).rejects.toMatchObject({ status: 403 });
    expect(f.personal).toHaveLength(0);
    expect(f.platform).toHaveLength(0);
  });

  it('recognises the owner on direct recovery navigation without delegating the browser credential', async () => {
    const { env } = await fixture('anonymous');
    const path = '/__mosetta__/distributions/recovery';
    const headers = { cookie: BROWSER_SESSION_COOKIE + '=' + COOKIE, 'sec-fetch-site': 'none',
      'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
    const access = (route: string, init?: RequestInit) => new IdentityHostAccess(
      new Request(SITE + route, { headers, ...init }), PROJECT, env,
    );
    const navigation = access(path);
    expect((await navigation.caller())?.person.id).toBe('alice');
    expect(await navigation.callbackCaller()).toBeNull();
    expect(await navigation.bindInvocation(() => ({ fetch: () => Promise.resolve(new Response()) }))).toBeNull();
    expect(await access(path + '/other').caller()).toBeNull();
    expect(await access(path, { method: 'POST' }).caller()).toBeNull();
    for (const [name, value] of [['sec-fetch-site', 'cross-site'], ['sec-fetch-dest', 'iframe'], ['origin', 'https://other.test']] as const) {
      expect(await access(path, { headers: { ...headers, [name]: value } }).caller()).toBeNull();
    }
  });

  it('freezes explicit credential selection and excludes the cross-site editor navigation cookie exception from native ports', async () => {
    const f = await fixture('program');
    await f.run();
    f.incoming.headers.set('authorization', 'Bearer ' + f.human.accessToken);
    await f.run();
    expect(f.personal).toHaveLength(0);
    expect(f.platform.map((props) => props.credential)).toEqual([f.program.accessToken, f.program.accessToken]);
    const nav = await fixture('anonymous', { origin: '', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' });
    // No Origin header is normal for a top-level navigation.
    const browser = new IdentityHostAccess(new Request(SITE + '/workbench', { headers: { cookie: BROWSER_SESSION_COOKIE + '=' + COOKIE,
      'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } }), PROJECT, nav.env, { editPages: ['/workbench'] });
    expect(await browser.bindInvocation(() => ({ fetch: () => Promise.resolve(new Response()) }))).toBeNull();
    expect(nav.browserAccess).not.toHaveBeenCalled();
    const anon = new IdentityHostAccess(new Request(SITE), PROJECT, nav.env);
    expect(await anon.bindInvocation(() => ({ fetch: () => Promise.resolve(new Response()) }))).toBeNull();
    expect(nav.profile).not.toHaveBeenCalled();
  });
});
