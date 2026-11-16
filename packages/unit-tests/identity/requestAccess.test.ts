import { beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { AccessKeyRepository, AccessPassIssuer, AccessPassPolicy, AccessPassVerifier, CurrentIdentity, CurrentProjectAccess, CurrentProjectAccessCache, IdentityClient,
  IdentityError, IdentityRequestAccess, IdentityService, IdentitySessionManager, MemoryIdentitySessions, PublicAccessKeysCache } from '../../identity/src/identity';

let keys: AccessKeyRepository;
const policy = new AccessPassPolicy({ issuer: 'https://identity.test', audience: 'mosetta:test' });
beforeAll(async () => {
  keys = new AccessKeyRepository({ keys: [{ ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'requests' }] }, 'requests');
});

describe('one request identity and effective program access', () => {
  async function fixture() {
    let time = 1_800_000_000_000;
    let browserReads = 0;
    let projectReads = 0;
    let available = true;
    const now = () => time;
    const seconds = () => Math.floor(time / 1000);
    const sessions = new MemoryIdentitySessions();
    const manager = new IdentitySessionManager(policy, keys, sessions, seconds);
    const human = await manager.open({ personId: 'alice', kind: 'session', label: 'Browser' });
    const program = await manager.open({ personId: 'alice', kind: 'program', label: 'Agent',
      grant: { id: 'program-grant', ceiling: [{ projectId: 'project', permission: 'content.read', scopeId: 'blog' }] } });
    const permissions = [{ projectId: 'project', permission: '*', scopeId: '*' }];
    const current = new CurrentProjectAccess(sessions, sessions, { read: (_personId, projectId) => {
      projectReads += 1;
      if (!available) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return Promise.resolve({ projectId, scopeIds: ['common', 'blog'], may: permissions,
        operations: [{ name: 'content.read', target: 'resource' }], checkedAtMs: now(), expiresAtMs: now() + 10_000 });
    } }, now);
    const verifier = new AccessPassVerifier(policy, keys, seconds);
    const parent = await verifier.verify(human.accessToken);
    await sessions.createGrant({ id: 'delegated-grant', personId: 'alice', sessionId: human.sessionId, kind: 'delegated', audience: policy.audience,
      ceiling: [{ projectId: 'project', permission: 'content.read', scopeId: 'blog' }], issuedAt: seconds(), expiresAt: parent.expiresAt,
      revokedAt: null, parentTokenId: parent.tokenId });
    const delegated = await new AccessPassIssuer(policy, keys, seconds).issue({ personId: 'alice', sessionId: human.sessionId,
      kind: 'delegated', grantId: 'delegated-grant', sessionExpiresAt: human.sessionExpiresAt, parent, via: ['platform'] });
    const service = new IdentityService(keys, verifier, new CurrentIdentity(sessions, sessions, now), current, manager,
      { person: (id) => Promise.resolve({ id, login: 'Alice', via: 'https://upstream.test' }) });
    const cache = new PublicAccessKeysCache(now);
    const client = new IdentityClient(new AccessPassVerifier(policy, cache.using(() => Promise.resolve(service.jwks())), seconds),
      { current: (token, projectId, options) => service.current(token, projectId, options), profile: (token) => service.profile(token) },
      new CurrentProjectAccessCache(null, now));
    const access = new IdentityRequestAccess(client, { access: (request) => {
      browserReads += 1;
      return Promise.resolve(request.headers.has('cookie') ? human.accessToken : null);
    } });
    return { access, human, program, delegated, sessions, permissions, browserReads: () => browserReads, projectReads: () => projectReads,
      advance: (ms: number) => {
        time += ms;
      }, unavailable: () => {
        available = false;
      } };
  }

  function request(token?: string, cookie = false): Request {
    const headers = new Headers();
    if (token !== undefined) headers.set('authorization', 'Bearer ' + token);
    if (cookie) headers.set('cookie', '__Host-mosetta-session=opaque');
    return new Request('https://site.test/workbench', { headers });
  }

  it('preserves the program kind and frozen ceiling even when the same browser owns the project', async () => {
    const f = await fixture();
    const caller = await f.access.caller(request(f.program.accessToken, true), 'project');
    expect(caller?.person.id).toBe('alice');
    expect(caller?.proof).toMatchObject({ kind: 'program', personId: 'alice', sessionId: f.program.sessionId });
    expect(caller?.current.may).toEqual([{ projectId: 'project', permission: 'content.read', scopeId: 'blog' }]);
    expect(f.browserReads()).toBe(0);
    expect(JSON.stringify(caller)).not.toContain(f.program.accessToken);
    expect(JSON.stringify(caller)).not.toContain(f.program.refreshToken);
  });

  it('never falls back to the browser after an explicit malformed, invalid or revoked bearer', async () => {
    const f = await fixture();
    for (const authorization of ['Basic credentials', 'Bearer ', 'Bearer mst_old', 'Bearer a.b.c', 'Bearer ' + f.program.accessToken + 'tampered']) {
      const asked = new Request('https://site.test/', { headers: { authorization, cookie: 'opaque' } });
      await expect(f.access.resolve(asked, 'project')).rejects.toMatchObject({ status: 401 });
    }
    await f.sessions.revoke(f.program.sessionId, 'alice', 1_800_000_000);
    await expect(f.access.resolve(request(f.program.accessToken, true), 'project')).rejects.toMatchObject({ status: 401 });
    expect(f.browserReads()).toBe(0);
  });

  it('uses private browser credentials only when no authorization header was supplied', async () => {
    const f = await fixture();
    expect(await f.access.resolve(request(), 'project')).toBeNull();
    const caller = await f.access.caller(request(undefined, true), 'project');
    expect(caller?.proof).toMatchObject({ kind: 'session', sessionId: f.human.sessionId });
    expect(caller?.current.may).toEqual([{ projectId: 'project', permission: '*', scopeId: '*' }]);
    const asserted = new Request('https://site.test/', { headers: { 'x-mosetta-identity': JSON.stringify({ id: 'alice', kind: 'session' }) } });
    expect(await f.access.resolve(asserted, 'project')).toBeNull();
  });

  it('opens personal interactive identity without project rights and denies programs with the same person ID', async () => {
    const f = await fixture();
    f.permissions.length = 0;
    expect(await f.access.interactive(request(undefined, true))).toMatchObject({ proof: { personId: 'alice', kind: 'session' }, person: { id: 'alice' } });
    expect(f.projectReads()).toBe(0);
    expect(await f.access.identity(request(f.program.accessToken))).toMatchObject({ proof: { kind: 'program' } });
    await expect(f.access.interactive(request(f.program.accessToken, true))).rejects.toMatchObject({ status: 403 });
    await f.sessions.revoke(f.human.sessionId, 'alice', 1_800_000_000);
    await expect(f.access.interactive(request(undefined, true))).rejects.toMatchObject({ status: 401 });
  });

  it('honors a forced fresh read and fails after the original cache deadline during an outage', async () => {
    const f = await fixture();
    const asked = request(f.program.accessToken);
    await f.access.resolve(asked, 'project');
    await f.access.resolve(asked, 'project');
    expect(f.projectReads()).toBe(1);
    await f.access.resolve(asked, 'project', { fresh: true });
    expect(f.projectReads()).toBe(2);
    f.unavailable();
    f.advance(10_000);
    await expect(f.access.resolve(asked, 'project')).rejects.toMatchObject({ status: 503 });
    expect(f.browserReads()).toBe(0);
  });

  it('retains a trusted delegated chain without turning a human parent into interactive access', async () => {
    const f = await fixture();
    const caller = await f.access.caller(request(f.delegated, true), 'project');
    expect(caller?.proof).toMatchObject({ kind: 'delegated', personId: 'alice', via: ['platform'] });
    expect(caller?.current.may).toEqual([{ projectId: 'project', permission: 'content.read', scopeId: 'blog' }]);
    await expect(f.access.interactive(request(f.delegated, true))).rejects.toMatchObject({ status: 403 });
    expect(f.browserReads()).toBe(0);
  });
});
