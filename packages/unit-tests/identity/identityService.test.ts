import { beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import type { JWK } from 'jose';
import { AccessKeyRepository, AccessPassIssuer, AccessPassPolicy, AccessPassVerifier, CurrentIdentity, CurrentProjectAccess, CurrentProjectAccessCache,
  IdentityClient, IdentityHttpHandler, IdentityHttpTransport, IdentityService, IdentitySessionManager, MemoryIdentitySessions } from '../../identity/src/identity';
import type { IIdentityDirectory } from '../../identity/src/identity';

const start = 1_800_000_000;
let jwk: JWK;
beforeAll(async () => {
  jwk = { ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'service' };
});

async function fixture(directory?: IIdentityDirectory) {
  let lookups = 0;
  const clock = () => start * 1000;
  const policy = new AccessPassPolicy({ issuer: 'https://identity.test', audience: 'mosetta:test' });
  const keys = new AccessKeyRepository({ keys: [jwk] }, 'service');
  const store = new MemoryIdentitySessions();
  const manager = new IdentitySessionManager(policy, keys, store, () => start);
  const tokens = await manager.open({ personId: 'alice', kind: 'session', label: 'Browser' });
  const capabilities = new CurrentProjectAccessCache(new CurrentProjectAccess(store, store, { read: (_personId, projectId) => {
    lookups += 1;
    return Promise.resolve({ projectId, accessRevision: 1, scopeIds: ['common'], may: [{ projectId, permission: 'content.read', scopeId: 'common' }],
      operations: [{ name: 'content.read', target: 'resource' }], checkedAtMs: clock(), expiresAtMs: clock() + 10_000 });
  } }, clock), clock);
  const verifier = new AccessPassVerifier(policy, new AccessKeyRepository(keys.jwks()), () => start);
  const service = new IdentityService(keys, verifier, new CurrentIdentity(store, store, clock), capabilities, manager,
    directory ?? { person: (id) => Promise.resolve({ id, login: 'Alice', via: 'https://upstream.test' }) }, 10_000, clock);
  return { service, http: new IdentityHttpHandler(service), tokens, store, policy, keys, lookups: () => lookups };
}

function query(token: string, body: unknown = { projectId: 'project' }): Request {
  return new Request('https://identity.test/capabilities', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

describe('identity service HTTP and trusted server transport', () => {
  it('publishes only public JWKS and reads capabilities from a locally verified bearer', async () => {
    const f = await fixture();
    const publicKeys = await f.http.handle(new Request('https://identity.test/.well-known/jwks.json'));
    expect(publicKeys?.status).toBe(200);
    expect(publicKeys?.headers.get('cache-control')).toContain('public');
    const text = await publicKeys!.text();
    expect(text).not.toContain(jwk.d);
    expect(JSON.parse(text).keys[0]).not.toHaveProperty('d');
    const response = await f.http.handle(query(f.tokens.accessToken));
    expect(response?.status).toBe(200);
    expect(response?.headers.get('cache-control')).toBe('no-store');
    expect(await response!.json()).toMatchObject({ personId: 'alice', projectId: 'project', accessRevision: 1, may: [{ projectId: 'project', permission: 'content.read', scopeId: 'common' }] });
    expect(f.lookups()).toBe(1);
  });

  it('never accepts asserted people, roles or proof objects instead of a bearer', async () => {
    const f = await fixture();
    for (const body of [{ projectId: 'project', personId: 'bob' }, { projectId: 'project', proof: { personId: 'bob' } }, { projectId: 'project', roles: ['owner'] }]) {
      expect((await f.http.handle(query(f.tokens.accessToken, body)))?.status).toBe(400);
    }
    const noBearer = new Request('https://identity.test/profile', { headers: { cookie: `mosetta-session=${f.tokens.accessToken}`, 'x-mosetta-identity': JSON.stringify({ sub: 'alice' }) } });
    expect((await f.http.handle(noBearer))?.status).toBe(401);
    expect(f.lookups()).toBe(0);
  });

  it('refuses a valid signature from a different installation audience', async () => {
    const f = await fixture();
    const foreign = await new AccessPassIssuer(new AccessPassPolicy({ issuer: f.policy.issuer, audience: 'mosetta:other' }), f.keys, () => start)
      .issue({ personId: 'alice', sessionId: f.tokens.sessionId, kind: 'session', sessionExpiresAt: start + 86400 });
    const response = await f.http.handle(query(foreign));
    expect(response?.status).toBe(401);
    expect(await response!.text()).not.toContain(foreign);
    expect(f.lookups()).toBe(0);
  });

  it('reads the current profile without needing a project content permission, and checks revocation', async () => {
    const f = await fixture();
    expect(await f.service.profile(f.tokens.accessToken)).toEqual({ id: 'alice', login: 'Alice', via: 'https://upstream.test', cacheable: true, checkedAtMs: start * 1000, expiresAtMs: start * 1000 + 10_000 });
    expect(f.lookups()).toBe(0);
    await f.store.revoke(f.tokens.sessionId, 'alice', start);
    expect((await f.http.handle(new Request('https://identity.test/profile', { headers: { authorization: `Bearer ${f.tokens.accessToken}` } })))?.status).toBe(401);
  });

  it('keeps refresh on the trusted interface and exposes no public refresh endpoint', async () => {
    const f = await fixture();
    expect(await f.http.handle(new Request('https://identity.test/refresh', { method: 'POST', body: f.tokens.refreshToken }))).toBeNull();
    const next = await f.service.refresh(f.tokens.refreshToken);
    expect(next.sessionId).toBe(f.tokens.sessionId);
    await expect(f.service.refresh(f.tokens.refreshToken)).rejects.toMatchObject({ status: 401 });
    await expect(f.service.profile(next.accessToken)).rejects.toMatchObject({ status: 401 });
  });

  it('limits streamed JSON even with a misleading Content-Length', async () => {
    const f = await fixture();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new Uint8Array(3000).fill(32));
      controller.enqueue(new Uint8Array(3000).fill(32));
    }, cancel() {
      cancelled = true;
    } });
    const request = new Request('https://identity.test/capabilities', { method: 'POST', headers: { authorization: `Bearer ${f.tokens.accessToken}`,
      'content-type': 'application/json', 'content-length': '1' }, body, ...{ duplex: 'half' } });
    expect((await f.http.handle(request))?.status).toBe(400);
    expect(cancelled).toBe(true);
    expect(f.lookups()).toBe(0);
  });

  it('handles protocol methods, malformed JSON and internal failures without raw diagnostics', async () => {
    const f = await fixture({ person: () => Promise.reject(new Error('sensitive internal diagnostic')) });
    const response = await f.http.handle(new Request('https://identity.test/profile', { headers: { authorization: `Bearer ${f.tokens.accessToken}` } }));
    expect(response?.status).toBe(503);
    expect(await response!.text()).not.toContain('sensitive internal diagnostic');
    expect((await f.http.handle(new Request('https://identity.test/capabilities', { method: 'GET' })))?.status).toBe(405);
    expect((await f.http.handle(new Request('https://identity.test/capabilities', { method: 'OPTIONS' })))?.status).toBe(204);
    const malformed = new Request('https://identity.test/capabilities', { method: 'POST', headers: { authorization: `Bearer ${f.tokens.accessToken}`, 'content-type': 'application/json' }, body: 'private-broken-body' });
    const failed = await f.http.handle(malformed);
    expect(failed?.status).toBe(400);
    expect(await failed!.text()).not.toContain('private-broken-body');
  });
});

describe('identity client over the verified HTTP service', () => {
  it('verifies locally and caches only capability data without retaining a bearer in the result', async () => {
    const f = await fixture();
    let fetches = 0;
    const transport = new IdentityHttpTransport('https://identity.test', async (input, init) => {
      fetches += 1;
      expect(init?.redirect).toBe('manual');
      return await f.http.handle(new Request(input, init)) ?? new Response(null, { status: 404 });
    });
    const client = new IdentityClient(new AccessPassVerifier(f.policy, new AccessKeyRepository(f.keys.jwks()), () => start), transport,
      new CurrentProjectAccessCache(null, () => start * 1000));
    const first = await client.resolve(f.tokens.accessToken, 'project');
    const second = await client.resolve(f.tokens.accessToken, 'project');
    expect(first.current).toEqual(second.current);
    expect(fetches).toBe(1);
    expect(JSON.stringify(first)).not.toContain(f.tokens.accessToken);
    expect(JSON.stringify(first)).not.toContain(f.tokens.refreshToken);
    expect(first.proof.personId).toBe('alice');
    await expect(client.resolve('not-a-pass', 'project')).rejects.toMatchObject({ status: 401 });
    expect(fetches).toBe(1);
  });

  it('rejects malformed and misbound capability responses and projects only the expected fields', async () => {
    const f = await fixture();
    const valid = await f.service.current(f.tokens.accessToken, 'project');
    for (const value of [null, { ...valid, personId: 'bob' }, { ...valid, projectId: 'another' }]) {
      const client = new IdentityClient(new AccessPassVerifier(f.policy, new AccessKeyRepository(f.keys.jwks()), () => start),
        new IdentityHttpTransport('https://identity.test', () => Promise.resolve(Response.json(value))), new CurrentProjectAccessCache(null, () => start * 1000));
      await expect(client.resolve(f.tokens.accessToken, 'project')).rejects.toMatchObject({ status: 503 });
    }
    const client = new IdentityClient(new AccessPassVerifier(f.policy, new AccessKeyRepository(f.keys.jwks()), () => start),
      new IdentityHttpTransport('https://identity.test', () => Promise.resolve(Response.json({ ...valid, privateToken: 'must-not-reach-caller' }))), new CurrentProjectAccessCache(null, () => start * 1000));
    expect((await client.resolve(f.tokens.accessToken, 'project')).current).not.toHaveProperty('privateToken');
  });

  it('never follows redirects with a bearer and maps transport outages separately from invalid passes', async () => {
    const f = await fixture();
    for (const status of [302, 401, 503]) {
      let calls = 0;
      const client = new IdentityClient(new AccessPassVerifier(f.policy, new AccessKeyRepository(f.keys.jwks()), () => start),
        new IdentityHttpTransport('https://identity.test', (input, init) => {
          calls += 1;
          expect(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).toBe('https://identity.test/capabilities');
          expect(init?.redirect).toBe('manual');
          return Promise.resolve(new Response(null, { status, headers: { location: 'https://attacker.test/' } }));
        }), new CurrentProjectAccessCache(null, () => start * 1000));
      await expect(client.resolve(f.tokens.accessToken, 'project')).rejects.toMatchObject({ status: status === 401 ? 401 : 503 });
      expect(calls).toBe(1);
    }
    expect(() => new IdentityHttpTransport('http://attacker.test')).toThrow();
  });

  it('keeps a profile bound to the verified subject and omits unexpected response fields', async () => {
    const f = await fixture();
    const client = new IdentityClient(new AccessPassVerifier(f.policy, new AccessKeyRepository(f.keys.jwks()), () => start),
      new IdentityHttpTransport('https://identity.test', () => Promise.resolve(Response.json({ id: 'alice', login: 'Alice', via: 'https://upstream.test', privateToken: 'secret' }))));
    expect(await client.profile(f.tokens.accessToken)).toEqual({ id: 'alice', login: 'Alice', via: 'https://upstream.test' });
    const other = new IdentityClient(new AccessPassVerifier(f.policy, new AccessKeyRepository(f.keys.jwks()), () => start),
      new IdentityHttpTransport('https://identity.test', () => Promise.resolve(Response.json({ id: 'bob', login: 'Bob', via: 'https://upstream.test' }))));
    await expect(other.profile(f.tokens.accessToken)).rejects.toMatchObject({ status: 503 });
  });
});


describe('HTTP access revision boundary', () => {
  it.each([0, 18, Number.MAX_SAFE_INTEGER])('preserves revision %s and the source deadline directly over HTTP', async (accessRevision) => {
    const f = await fixture();
    const valid = { ...await f.service.current(f.tokens.accessToken, 'project'), accessRevision };
    const transport = new IdentityHttpTransport('https://identity.test', () => Promise.resolve(Response.json(valid)));
    expect(await transport.current(f.tokens.accessToken, 'project', { fresh: false })).toEqual(valid);
  });

  it.each([undefined, null, -1, 0.5, '1', Number.MAX_SAFE_INTEGER + 1])('refuses missing or malformed HTTP revision %s without coercion', async (accessRevision) => {
    const f = await fixture();
    const valid = await f.service.current(f.tokens.accessToken, 'project');
    const transport = new IdentityHttpTransport('https://identity.test', () => Promise.resolve(Response.json({ ...valid, accessRevision })));
    await expect(transport.current(f.tokens.accessToken, 'project', { fresh: false })).rejects.toMatchObject({ status: 503 });
  });
});
