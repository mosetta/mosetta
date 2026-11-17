import { beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { AccessKeyRepository, AccessPassIssuer, AccessPassPolicy, AccessPassVerifier, CurrentIdentity, CurrentProjectAccess, CurrentProjectAccessCache, IdentityClient,
  IdentityError, IdentityCallerProfiles, IdentityProfiles, IdentityRequestAccess, IdentityService, IdentitySessionManager, MemoryIdentitySessions, PublicAccessKeysCache } from '../../identity/src/identity';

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
    let profileReads = 0;
    let browserToken: string | null = null;
    const delegatedTokens: string[] = [];
    let available = true;
    const now = () => time;
    const seconds = () => Math.floor(time / 1000);
    const sessions = new MemoryIdentitySessions();
    const manager = new IdentitySessionManager(policy, keys, sessions, seconds);
    const human = await manager.open({ personId: 'alice', kind: 'session', label: 'Browser' });
    browserToken = human.accessToken;
    const program = await manager.open({ personId: 'alice', kind: 'program', label: 'Agent',
      grant: { id: 'program-grant', ceiling: [{ projectId: 'project', permission: 'content.read', scopeId: 'blog' }] } });
    const permissions = [{ projectId: 'project', permission: '*', scopeId: '*' }];
    const current = new CurrentProjectAccess(sessions, sessions, { read: (_personId, projectId) => {
      projectReads += 1;
      if (!available) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return Promise.resolve({ projectId, accessRevision: 1, scopeIds: ['common', 'blog'], may: permissions,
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
      { person: (id) => Promise.resolve({ id, login: 'Alice', via: 'https://upstream.test' }) }, 10_000, now);
    const cache = new PublicAccessKeysCache(now);
    const client = new IdentityClient(new AccessPassVerifier(policy, cache.using(() => Promise.resolve(service.jwks())), seconds),
      { current: (token, projectId, options) => service.current(token, projectId, options), profile: (token) => {
        profileReads += 1;
        if (!available) throw new IdentityError('IDENTITY_UNAVAILABLE');
        return service.profile(token);
      } },
      new CurrentProjectAccessCache(null, now), new IdentityProfiles(now));
    const access = new IdentityRequestAccess(client, { access: (request) => {
      browserReads += 1;
      return Promise.resolve(request.headers.has('cookie') ? browserToken : null);
    } }, { delegate: (token) => {
      delegatedTokens.push(token);
      return Promise.resolve({ accessToken: 'private-delegation-result', expiresAt: seconds() + 60 });
    } }, new IdentityCallerProfiles(now));
    return { access, human, program, delegated, sessions, permissions, delegatedTokens,
      browserToken: (token: string) => {
        browserToken = token;
      }, profileReads: () => profileReads, browserReads: () => browserReads, projectReads: () => projectReads,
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

  it('keeps the same selected credential for resolution and delegation within the request', async () => {
    const f = await fixture();
    const asked = request(undefined, true);
    const original = await f.access.caller(asked, 'project');
    f.browserToken(f.program.accessToken);
    asked.headers.set('authorization', 'Bearer changed-after-selection');
    expect((await f.access.resolve(asked, 'project'))?.proof.tokenId).toBe(original?.proof.tokenId);
    await f.access.delegate(asked, { via: 'host', projects: [{ projectId: 'project' }] });
    expect(f.browserReads()).toBe(1);
    expect(f.delegatedTokens).toEqual([f.human.accessToken]);
    const next = await f.access.caller(request(undefined, true), 'project');
    expect(next?.proof.kind).toBe('program');
  });

  it('uses cached caller metadata only until the same original capability deadline', async () => {
    const f = await fixture();
    const asked = request(f.program.accessToken);
    const first = await f.access.caller(asked, 'project');
    expect(first?.person.login).toBe('Alice');
    expect(f.profileReads()).toBe(1);
    f.unavailable();
    f.advance(9999);
    expect(await f.access.caller(asked, 'project')).toEqual(first);
    expect(f.profileReads()).toBe(1);
    await expect(f.access.caller(asked, 'project', { fresh: true })).rejects.toMatchObject({ status: 503 });
    f.advance(1);
    await expect(f.access.caller(asked, 'project')).rejects.toMatchObject({ status: 503 });
  });

  it('forwards the frozen pass inside a trusted transport without promoting a program to its owner', async () => {
    const f = await fixture();
    const asked = request(f.program.accessToken, true);
    const original = await f.access.caller(asked, 'project');
    asked.headers.set('authorization', 'Bearer ' + f.human.accessToken);
    const target = new Request('https://api.test/action', {
      method: 'POST', body: 'payload', headers: { authorization: 'Bearer ' + f.human.accessToken, cookie: 'browser=owner' },
    });
    const response = await f.access.forward(asked, target, async (forwarded) => {
      expect(forwarded.redirect).toBe('manual');
      expect(forwarded.headers.has('cookie')).toBe(false);
      expect(await forwarded.text()).toBe('payload');
      const caller = await f.access.caller(forwarded, 'project');
      expect(caller?.proof).toEqual(original?.proof);
      expect(caller?.current.may).toEqual([{ projectId: 'project', permission: 'content.read', scopeId: 'blog' }]);
      return new Response(JSON.stringify({ kind: caller?.proof.kind }), { status: 202 });
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ kind: 'program' });
    expect(f.browserReads()).toBe(0);
  });

  it('strips target credentials for an anonymous proxy and rejects a malformed selected credential before sending', async () => {
    const f = await fixture();
    const target = () => new Request('https://api.test/', { headers: { authorization: 'Bearer owner', cookie: 'browser=owner' } });
    await f.access.forward(request(), target(), (forwarded) => {
      expect(forwarded.headers.has('authorization')).toBe(false);
      expect(forwarded.headers.has('cookie')).toBe(false);
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    const malformed = new Request('https://site.test/', { headers: { authorization: 'Basic bad', cookie: 'browser=owner' } });
    let sent = false;
    await expect(f.access.forward(malformed, target(), () => {
      sent = true;
      return Promise.resolve(new Response());
    })).rejects.toMatchObject({ status: 401 });
    expect(sent).toBe(false);
    expect(f.browserReads()).toBe(1);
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
