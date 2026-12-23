import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { AccessKeyRepository, AccessPassPolicy, AccessPassVerifier, CurrentIdentity, CurrentProjectAccess, IdentityError,
  IdentityProfiles, IdentityService, IdentitySessionManager, MemoryIdentitySessions } from '../../identity/src/identity';
import type { IIdentityProfile } from '../../identity/src/identity';
import { MemoryRegistry } from '../../tenancy/src/tenancy';
import { SITE_PERMISSIONS } from '../../content/src/permissionCatalogue';
import { RolePolicy } from '../../server-action/src/access/access';
import { IdentityReplies } from '../../auth-service/src/consumerEntry';
import type { IIdentityServiceBinding } from '../../auth-service/src/consumerEntry';
import { identityConsumerOf } from '../../auth-service/src/consumerEntry';
import { IdentityApiAccess } from '../../auth-service/src/consumerEntry';

let keys: AccessKeyRepository;
const policy = new AccessPassPolicy({ issuer: 'https://root.test', audience: 'mosetta:profile-cache' });
beforeAll(async () => {
  keys = new AccessKeyRepository({ keys: [{ ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'profiles' }] }, 'profiles');
});
afterEach(() => vi.restoreAllMocks());

async function fixture(serverTtl = 10_000, clientTtl = 10_000, currentTtl = serverTtl) {
  let time = 1_800_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => time);
  const now = () => time;
  const seconds = () => Math.floor(time / 1000);
  const registry = new MemoryRegistry();
  const person = await registry.signIn({ issuer: 'test', subject: 'alice', login: 'Alice' });
  await registry.setProjectLimit(person, 2);
  const made = await registry.create({ subdomain: 'profiles', owner: person, status: 'active' });
  if (!made.ok) throw new Error(made.message);
  const project = made.project;
  const sessions = new MemoryIdentitySessions();
  const manager = new IdentitySessionManager(policy, keys, sessions, seconds);
  const issue = () => manager.open({ personId: person.id, kind: 'program', label: 'Profiles', grant: { id: crypto.randomUUID(),
    ceiling: [{ projectId: project.id, permission: 'content.read', scopeId: 'common' }] } });
  const program = await issue();
  const another = await issue();
  const human = await manager.open({ personId: person.id, kind: 'session', label: 'Browser' });
  const verifier = new AccessPassVerifier(policy, keys, seconds);
  const current = new CurrentProjectAccess(sessions, sessions, { read: async (personId, projectId) => {
    const state = await registry.roleState(projectId);
    if (!state) throw new IdentityError('FORBIDDEN');
    const may = new RolePolicy(projectId, state.roles, state.scopeIds, SITE_PERMISSIONS).expand(state.members.filter(({ userId }) => userId === personId).map(({ roleId }) => ({ roleId })));
    return { projectId, accessRevision: state.revision, scopeIds: state.scopeIds, may, operations: SITE_PERMISSIONS, checkedAtMs: now(), expiresAtMs: now() + 10_000 };
  } }, now, currentTtl);
  let login = 'Alice';
  let delay = 0;
  const service = new IdentityService(keys, verifier, new CurrentIdentity(sessions, sessions, now), current, manager,
    { person: (id) => {
      time += delay;
      return Promise.resolve({ id, login, via: 'test' });
    } }, serverTtl, now);
  let offline = false;
  let profileReads = 0;
  let transform: (profile: IIdentityProfile) => unknown = (value) => value;
  const unused = () => Promise.reject(new Error('No browser or legacy identity adapter'));
  const binding: IIdentityServiceBinding = {
    publicKeys: () => Promise.resolve({ ok: true, value: service.jwks() }),
    current: (token, target, fresh) => IdentityReplies.capture(() => {
      if (offline) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return service.current(token, target, { fresh });
    }),
    profile: (token) => IdentityReplies.capture(async () => {
      profileReads += 1;
      if (offline) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return transform(await service.profile(token)) as IIdentityProfile;
    }),
    browserAccess: unused, refresh: unused, redeemBrowser: unused, prepareBrowser: unused, completeBrowser: unused, revokeBrowser: unused, delegate: unused,
  };
  const env = { IDENTITY_ISSUER: policy.issuer, IDENTITY_AUDIENCE: policy.audience, AUTHORIZATION_TTL_MS: String(clientTtl), IDENTITY_AUTHORITY: binding };
  const request = (token = program.accessToken) => new Request('https://api.test/mcp', { headers: { authorization: 'Bearer ' + token } });
  const who = (token = program.accessToken) => new IdentityApiAccess(request(token), env).person();
  return { service, env, binding, request, who, program, another, human, person, project, now, verifier,
    profileReads: () => profileReads,
    advance: (ms: number) => {
      time += ms;
    },
    offline: () => {
      offline = true;
    },
    rename: (name: string) => {
      login = name;
    },
    delay: (ms: number) => {
      delay = ms;
    },
    transform: (change: (value: IIdentityProfile) => unknown) => {
      transform = change;
    },
  };
}

describe('bounded WHO data across real signed API requests', () => {
  it('bounds repeated access and profile reads at expiry across individually verified requests', async () => {
    const f = await fixture();
    const caller = () => identityConsumerOf(f.env).caller(f.request(), f.project.id);
    const first = await caller();
    f.advance(10_000);
    const current = f.binding.current.bind(f.binding);
    const profile = f.binding.profile.bind(f.binding);
    const wait = () => new Promise<void>(resolve => setTimeout(resolve, 20));
    const accessReads = vi.spyOn(f.binding, 'current').mockImplementation(async (...args) => {
      await wait();
      return current(...args);
    });
    const profileReads = vi.spyOn(f.binding, 'profile').mockImplementation(async (...args) => {
      await wait();
      return profile(...args);
    });
    const results = await Promise.all(Array.from({ length: 16 }, caller));
    expect(results.every(value => value?.current.checkedAtMs === f.now() && value.person.id === f.person.id)).toBe(true);
    expect(new Set(results.map(value => value?.current.may)).size).toBe(16);
    expect(results[0]?.current.may).toEqual(first?.current.may);
    expect([accessReads.mock.calls.length, profileReads.mock.calls.length]).toEqual([1, 1]);
  });

  it('does not wait for another profile when forced or when the local TTL is zero', async () => {
    const f = await fixture();
    const proof = await f.verifier.verify(f.program.accessToken);
    const value = await f.service.profile(f.program.accessToken);
    for (const ttl of [0, 10_000]) {
      const cache = new IdentityProfiles(f.now, ttl);
      const pending = Promise.withResolvers<IIdentityProfile>();
      const first = cache.read(proof, () => pending.promise);
      const unavailable = vi.fn(() => Promise.reject(new IdentityError('IDENTITY_UNAVAILABLE')));
      const fresh = cache.read(proof, unavailable, { fresh: ttl > 0 });
      expect(unavailable).toHaveBeenCalledTimes(1);
      await expect(fresh).rejects.toMatchObject({ status: 503 });
      pending.resolve(value);
      await first;
      await expect(cache.read(proof, unavailable)).rejects.toMatchObject({ status: 503 });
      expect(unavailable).toHaveBeenCalledTimes(2);
    }
  });

  it('shares only verified profile data across events, copies output, and expires at the original server deadline', async () => {
    const f = await fixture();
    const first = await f.who();
    expect(first).toEqual({ id: f.person.id, login: 'Alice', via: 'test' });
    (first as { login: string }).login = 'mutated';
    await f.who();
    expect(f.profileReads()).toBe(1);
    f.advance(9999);
    f.offline();
    expect((await f.who()).login).toBe('Alice');
    expect(f.profileReads()).toBe(1);
    f.advance(1);
    await expect(f.who()).rejects.toMatchObject({ status: 503 });
    expect(f.profileReads()).toBe(2);
  });

  it('locally verifies every token before a hit and isolates another signed token for the same person', async () => {
    const f = await fixture();
    await f.who();
    const parts = f.program.accessToken.split('.');
    parts[1] = btoa('{"sub":"forged"}').replace(/=/g, '');
    await expect(f.who(parts.join('.'))).rejects.toMatchObject({ status: 401 });
    expect(f.profileReads()).toBe(1);
    expect((await f.who(f.another.accessToken)).id).toBe(f.person.id);
    expect(f.profileReads()).toBe(2);
    expect((await f.who()).id).toBe(f.person.id);
    expect(f.profileReads()).toBe(2);
  });

  it('keeps identity and interactive reads fresh and invalidates an older positive WHO entry on a failed fresh read', async () => {
    const f = await fixture();
    await f.who();
    const access = identityConsumerOf(f.env);
    f.rename('Updated');
    expect((await access.cachedIdentity(f.request(), { fresh: true }))?.person.login).toBe('Updated');
    expect(f.profileReads()).toBe(2);
    expect((await access.identity(f.request()))?.person.login).toBe('Updated');
    expect(f.profileReads()).toBe(3);
    expect((await access.interactive(f.request(f.human.accessToken)))?.proof.kind).toBe('session');
    expect(f.profileReads()).toBe(4);
    f.offline();
    await expect(access.identity(f.request())).rejects.toMatchObject({ status: 503 });
    await expect(f.who()).rejects.toMatchObject({ status: 503 });
  });

  it.each([[3000, 10_000], [10_000, 2000]])('clamps original lifetime by server %s and client %s TTL', async (serverTtl, clientTtl) => {
    const f = await fixture(serverTtl, clientTtl);
    await f.who();
    f.advance(Math.min(serverTtl, clientTtl) - 1);
    f.offline();
    await f.who();
    f.advance(1);
    await expect(f.who()).rejects.toMatchObject({ status: 503 });
  });

  it.each([[0, 10_000], [10_000, 0]])('retains no WHO data with server %s or client %s TTL', async (serverTtl, clientTtl) => {
    const f = await fixture(serverTtl, clientTtl);
    await f.who();
    await f.who();
    expect(f.profileReads()).toBe(2);
    f.offline();
    await expect(f.who()).rejects.toMatchObject({ status: 503 });
  });

  it('uses only fresh legacy/custom profiles without inventing status or a local TTL', async () => {
    const f = await fixture();
    f.transform(({ id, login, via }) => ({ id, login, via }));
    await f.who();
    f.rename('Second');
    expect((await f.who()).login).toBe('Second');
    expect(f.profileReads()).toBe(2);
    await identityConsumerOf(f.env).caller(f.request(), f.project.id);
    await identityConsumerOf(f.env).caller(f.request(), f.project.id);
    expect(f.profileReads(), 'caller display cache cannot invent the missing WHO deadline').toBe(4);
  });

  it.each([
    { cacheable: true }, { checkedAtMs: 1 }, { expiresAtMs: 2 },
    { cacheable: 'true', checkedAtMs: 1_800_000_000_000, expiresAtMs: 1_800_000_001_000 },
    { cacheable: true, checkedAtMs: -1, expiresAtMs: 1 },
    { cacheable: true, checkedAtMs: 1_800_000_005_001, expiresAtMs: 1_800_000_015_000 },
    { cacheable: true, checkedAtMs: 1_800_000_000_000, expiresAtMs: 1_799_999_999_999 },
    { cacheable: true, checkedAtMs: 1_800_000_000_000, expiresAtMs: Infinity },
  ])('refuses partial or malformed authoritative profile timing %#', async (stamp) => {
    const f = await fixture();
    f.transform(({ id, login, via }) => ({ id, login, via, ...stamp }));
    await expect(f.who()).rejects.toMatchObject({ status: 503 });
  });

  it('normalizes bounded cross-isolate clock skew on WHO and caller profiles without extending TTL', async () => {
    const f = await fixture();
    f.transform((profile) => ({
      ...profile,
      checkedAtMs: (profile.checkedAtMs ?? f.now()) + 50,
      expiresAtMs: (profile.expiresAtMs ?? f.now() + 10_000) + 50,
    }));
    const person = await f.who();
    expect(person).toEqual({ id: f.person.id, login: 'Alice', via: 'test' });
    // Cached hit succeeds immediately and expires at exact remaining 10_000ms (not +50ms).
    f.advance(9_999);
    f.offline();
    expect((await f.who()).login).toBe('Alice');
    expect(f.profileReads()).toBe(1);
    f.advance(1);
    await expect(f.who()).rejects.toMatchObject({ status: 503 });
    // Caller profile path also normalizes bounded forward skew.
    const f2 = await fixture();
    f2.transform((profile) => ({
      ...profile,
      checkedAtMs: (profile.checkedAtMs ?? f2.now()) + 50,
      expiresAtMs: (profile.expiresAtMs ?? f2.now() + 10_000) + 50,
    }));
    const caller = await identityConsumerOf(f2.env).caller(f2.request(), f2.project.id);
    expect(caller?.person.login).toBe('Alice');
  });

  it('uses the current event binding on a miss rather than retaining an old loader or RPC promise', async () => {
    const f = await fixture();
    await f.who();
    let replacements = 0;
    f.env.IDENTITY_AUTHORITY = { ...f.binding, profile: (token) => {
      replacements += 1;
      return IdentityReplies.capture(() => f.service.profile(token));
    } };
    f.advance(10_000);
    f.rename('New binding');
    expect((await f.who()).login).toBe('New binding');
    expect(replacements).toBe(1);
    expect(f.profileReads()).toBe(1);
  });

  it('shares the bounded display profile with the API’s Root factories without extending it', async () => {
    const f = await fixture();
    const api = new IdentityApiAccess(f.request(), f.env);
    await api.person();
    const native = { fetch: () => Promise.resolve(Response.json({ ok: true })) };
    const create = vi.fn(({ person, proof }: { person: { id: string }; proof: { personId: string } }) => {
      expect(person.id).toBe(f.person.id);
      expect(proof.personId).toBe(f.person.id);
      return Promise.resolve(native);
    });
    expect(await api.bindInvocation(create)).toBe(native);
    expect(await api.bindInvocation(create)).toBe(native);
    expect(f.profileReads()).toBe(1);
    expect(create).toHaveBeenCalledTimes(2);
    f.advance(10_000);
    f.offline();
    await expect(api.bindInvocation(create)).rejects.toMatchObject({ status: 503 });
    expect(f.profileReads()).toBe(2);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('does not turn profile I/O or WHO reads into a later capability deadline', async () => {
    const f = await fixture();
    const start = f.now();
    f.delay(4000);
    const found = await identityConsumerOf(f.env).caller(f.request(), f.project.id);
    expect(found?.current).toMatchObject({ checkedAtMs: start, expiresAtMs: start + 10_000 });
    expect(f.now()).toBe(start + 4000);
    f.advance(6000);
    f.offline();
    await expect(identityConsumerOf(f.env).caller(f.request(), f.project.id)).rejects.toMatchObject({ status: 503 });
  });

  it('keeps an earlier WHO stamp when later capabilities live longer and fails closed at the shorter profile deadline', async () => {
    const f = await fixture(3000, 10_000, 10_000);
    const currentReads = vi.spyOn(f.binding, 'current');
    const start = f.now();
    await f.who();
    f.advance(2000);
    const caller = await identityConsumerOf(f.env).caller(f.request(), f.project.id);
    expect(caller?.current.expiresAtMs).toBe(start + 12_000);
    expect(f.profileReads(), 'who and caller share the same original stamped display data').toBe(1);
    expect(currentReads).toHaveBeenCalledTimes(1);
    f.advance(999);
    await identityConsumerOf(f.env).caller(f.request(), f.project.id);
    f.advance(1);
    f.offline();
    await expect(identityConsumerOf(f.env).caller(f.request(), f.project.id)).rejects.toMatchObject({ status: 503 });
    expect(currentReads, 'capability data still lives until 12 seconds').toHaveBeenCalledTimes(1);
    expect(f.profileReads()).toBe(2);
  });

  it('bounds by pass expiration and refuses an initial profile read that outlives its server window', async () => {
    const f = await fixture(1_000_000, 1_000_000);
    const status = await f.service.profile(f.program.accessToken);
    expect(status.expiresAtMs).toBe(f.program.expiresAt * 1000);
    await f.who();
    f.advance(600_000);
    await expect(f.who()).rejects.toMatchObject({ status: 401 });
    expect(f.profileReads()).toBe(1);
    const slow = await fixture();
    slow.delay(10_001);
    await expect(slow.who()).rejects.toMatchObject({ status: 503 });
  });

  it('rejects invalid cache bounds', () => {
    expect(() => new IdentityProfiles(Date.now, -1)).toThrow();
    expect(() => new IdentityProfiles(Date.now, Number.NaN)).toThrow();
    expect(() => new IdentityProfiles(Date.now, 1000, 0)).toThrow();
  });
});
