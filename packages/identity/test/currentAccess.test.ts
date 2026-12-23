import { beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import type { JWK } from 'jose';
import { AccessKeyRepository, AccessPassIssuer, AccessPassPolicy, AccessPassVerifier, CurrentIdentity, CurrentProjectAccess, CurrentProjectAccessCache,
  GrantCeilings, IdentityError, IdentitySessionManager, MemoryIdentitySessions } from '../src/identity';
import type { IAccessProof, IIdentityGrant, IProjectAuthorizationSource } from '../src/identity';
import { AccessPolicy } from '../src/authorization';
import type { IOperationDefinition, IProjectAllowance } from '../src/authorization';

const start = 1_800_000_000_000;
let jwk: JWK;
const configuration = new AccessPassPolicy({ issuer: 'https://auth.test', audience: 'mosetta:test' });
const baseOperations: IOperationDefinition[] = [{ name: 'content.read', target: 'resource' }, { name: 'content.edit', target: 'resource' }, { name: 'code.release', target: 'project' }];

beforeAll(async () => {
  jwk = { ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'current' };
});

function fixture(ttl = 10_000) {
  let now = start;
  let revision = 0;
  let scopes = ['common', 'blog'];
  let operations = [...baseOperations];
  let held: readonly IProjectAllowance[] = [{ projectId: 'project', permission: '*', scopeId: '*' }];
  let unavailable = false;
  let catalogueAt: number | null = null;
  let failFresh = false;
  let retainExpired = false;
  let ids = 0;
  const requests: { fresh: boolean; at: number }[] = [];
  const clock = () => now;
  const seconds = () => Math.floor(now / 1000);
  const store = new MemoryIdentitySessions();
  const keys = new AccessKeyRepository({ keys: [jwk] }, 'current');
  const manager = new IdentitySessionManager(configuration, keys, store, seconds);
  const verifier = new AccessPassVerifier(configuration, new AccessKeyRepository(keys.jwks()), seconds);
  const issuer = new AccessPassIssuer(configuration, keys, seconds);
  const projectSource: IProjectAuthorizationSource = { read: (_person, projectId, fresh) => {
    requests.push({ fresh, at: now });
    if (unavailable || fresh && failFresh) return Promise.reject(new IdentityError('IDENTITY_UNAVAILABLE'));
    if (fresh && !retainExpired) catalogueAt = null;
    const at = catalogueAt ?? now;
    return Promise.resolve({ catalogue: { sourceKey: 'c'.repeat(64), sourceGeneration: 1, revision: 1, hash: 'd'.repeat(64) }, projectId, accessRevision: revision, scopeIds: [...scopes], operations: [...operations], may: held.map((one) => ({ ...one, projectId })), checkedAtMs: at, expiresAtMs: at + 10_000 });
  } };
  const authority = new CurrentProjectAccess(store, store, projectSource, clock, ttl);
  const rootCache = new CurrentProjectAccessCache(authority, clock, ttl);
  async function open(kind: 'session' | 'program' = 'session') {
    const ceiling = GrantCeilings.snapshot([{ projectId: 'project', scopeIds: scopes, operations, current: { may: held }, selected: { may: held } }]);
    const tokens = await manager.open({ personId: 'alice', kind, label: 'Test session', ...(kind === 'program' ? { grant: { id: `consent-${++ids}`, ceiling } } : {}) });
    return { tokens, proof: await verifier.verify(tokens.accessToken) };
  }
  async function delegate(parent: IAccessProof, ceiling: readonly IProjectAllowance[], audience = configuration.audience) {
    const id = `delegated-${++ids}`;
    const grant: IIdentityGrant = { id, personId: parent.personId, sessionId: parent.sessionId, kind: 'delegated', audience,
      ceiling, issuedAt: seconds(), expiresAt: parent.expiresAt, revokedAt: null, parentTokenId: parent.tokenId,
      ...(parent.grantId ? { parentId: parent.grantId } : {}) };
    await store.createGrant(grant);
    const token = await issuer.issue({ personId: parent.personId, sessionId: parent.sessionId, kind: 'delegated', grantId: id,
      sessionExpiresAt: start / 1000 + 30 * 86400, parent, recipientAudience: audience, via: ['receiver'] });
    const recipient = audience === configuration.audience ? verifier : new AccessPassVerifier(new AccessPassPolicy({ issuer: configuration.issuer, audience }), new AccessKeyRepository(keys.jwks()), seconds);
    return recipient.verify(token);
  }
  return { store, authority, rootCache, requests, open, delegate, clock,
    revision: (value: unknown) => {
      revision = value as number;
    },
    time: (value: number) => {
      now = start + value;
    },
    rights: (value: readonly IProjectAllowance[]) => {
      held = value; revision += 1;
    },
    catalogue: (value: readonly IOperationDefinition[], scopeIds = scopes) => {
      operations = [...value]; scopes = [...scopeIds];
    },
    oldCatalogue: (age: number) => {
      catalogueAt = start + age;
    },
    fail: () => {
      unavailable = true;
    },
    failFresh: () => {
      failFresh = true;
    },
    retainExpired: () => {
      retainExpired = true;
    },
  };
}

describe('current session and project capabilities', () => {
  it('uses current roles and retains a human Owner wildcard without freezing ordinary browser access', async () => {
    const f = fixture();
    const { proof } = await f.open();
    expect(await f.authority.read(proof, 'project')).toMatchObject({ accessRevision: 0, kind: 'session', may: [{ projectId: 'project', permission: '*', scopeId: '*' }] });
    f.rights([{ projectId: 'project', permission: 'content.read', scopeId: 'common' }]);
    expect((await f.authority.read(proof, 'project')).may).toEqual([{ projectId: 'project', permission: 'content.read', scopeId: 'common' }]);
  });

  it('intersects a program with its fixed projects, scopes and operations after current rights grow', async () => {
    const f = fixture();
    const { proof } = await f.open('program');
    f.catalogue([...baseOperations, { name: 'future.operation', target: 'resource' }], ['common', 'blog', 'future']);
    const current = await f.authority.read(proof, 'project');
    const access = new AccessPolicy('project', current.scopeIds);
    expect(access.can(current, 'content.edit', 'blog')).toBe(true);
    expect(access.can(current, 'content.edit', 'future')).toBe(false);
    expect(access.can(current, 'future.operation', 'common')).toBe(false);
    expect((await f.authority.read(proof, 'future-project')).may).toEqual([]);
    f.rights([{ projectId: 'project', permission: 'content.read', scopeId: 'common' }]);
    expect((await f.authority.read(proof, 'project')).may).toEqual([{ projectId: 'project', permission: 'content.read', scopeId: 'common' }]);
  });

  it('invalidates a removed operation and does not broaden it when its target type changes', async () => {
    const f = fixture();
    const { proof } = await f.open('program');
    f.catalogue([{ name: 'code.release', target: 'resource' }], ['common', 'blog', 'future']);
    expect((await f.authority.read(proof, 'project')).may).toEqual([]);
  });

  it('checks the original person, session kind, grant reference and current revocation', async () => {
    const f = fixture();
    const { proof } = await f.open('program');
    for (const changed of [{ personId: 'bob' }, { kind: 'session' as const }, { grantId: 'another-grant' }, { sessionId: 'missing' }]) {
      await expect(f.authority.read({ ...proof, ...changed }, 'project')).rejects.toMatchObject({ code: 'INVALID_PASS', status: 401 });
    }
    await f.store.revokeGrant(proof.grantId!, proof.personId, start / 1000);
    await expect(f.authority.read(proof, 'project')).rejects.toMatchObject({ status: 401 });
  });

  it('retains every ancestor ceiling and revocation in a delegated chain', async () => {
    const f = fixture();
    const { proof } = await f.open('program');
    const onlyRead = [{ projectId: 'project', permission: 'content.read', scopeId: 'common' }];
    const first = await f.delegate(proof, onlyRead);
    // Even a malformed broader child record cannot escape the immutable parent ceiling.
    const child = await f.delegate(first, GrantCeilings.snapshot([{ projectId: 'project', scopeIds: ['common', 'blog'], operations: baseOperations,
      current: { may: [{ projectId: 'project', permission: '*', scopeId: '*' }] }, selected: { may: [{ projectId: 'project', permission: '*', scopeId: '*' }] } }]));
    expect((await f.authority.read(child, 'project')).may).toEqual(onlyRead);
    await f.store.revokeGrant(first.grantId!, proof.personId, start / 1000);
    await expect(f.authority.read(child, 'project')).rejects.toMatchObject({ status: 401 });
    expect((await f.authority.read(proof, 'project')).may.length).toBeGreaterThan(1);
  });

  it('binds an external recipient to its own grant audience and original human session', async () => {
    const f = fixture();
    const { proof } = await f.open();
    const delegated = await f.delegate(proof, [{ projectId: 'project', permission: 'content.read', scopeId: 'blog' }], 'external:receiver');
    expect(await f.authority.read(delegated, 'project')).toMatchObject({ personId: proof.personId, sessionId: proof.sessionId, kind: 'delegated', audience: 'external:receiver' });
    await expect(f.authority.read({ ...delegated, audience: configuration.audience }, 'project')).rejects.toMatchObject({ status: 401 });
    await f.store.revoke(proof.sessionId, proof.personId, start / 1000);
    await expect(f.authority.read(delegated, 'project')).rejects.toMatchObject({ status: 401 });
  });
});

describe('current identity family storage selection', () => {
  it('keeps session then grant reads for a store without a bulk snapshot port', async () => {
    const f = fixture();
    const { proof } = await f.open('program');
    const reads: string[] = [];
    const read = f.store.read.bind(f.store), grant = f.store.grant.bind(f.store);
    vi.spyOn(f.store, 'read').mockImplementation((id) => {
      reads.push('session'); return read(id);
    });
    vi.spyOn(f.store, 'grant').mockImplementation((id) => {
      reads.push('grant'); return grant(id);
    });
    expect(await new CurrentIdentity(f.store, f.store, f.clock).read(proof)).toMatchObject({
      session: { id: proof.sessionId }, grants: [{ id: proof.grantId }],
    });
    expect(reads).toEqual(['session', 'grant']);
  });

  it('never substitutes a session adapter bulk snapshot for a distinct grant port', async () => {
    const f = fixture();
    const { proof } = await f.open('program');
    const readFamily = vi.fn(() => Promise.reject(new IdentityError('IDENTITY_UNAVAILABLE')));
    Object.assign(f.store, { readFamily });
    const separate = { grant: f.store.grant.bind(f.store), createGrant: f.store.createGrant.bind(f.store),
      revokeGrant: f.store.revokeGrant.bind(f.store) };
    expect((await new CurrentIdentity(f.store, separate, f.clock).read(proof)).grants).toHaveLength(1);
    expect(readFamily).not.toHaveBeenCalled();
  });

  it('propagates an unavailable bulk snapshot without falling back to separate reads', async () => {
    const f = fixture();
    const { proof } = await f.open('program');
    const failure = new IdentityError('IDENTITY_UNAVAILABLE');
    const readFamily = vi.fn(() => Promise.reject(failure));
    Object.assign(f.store, { readFamily });
    const session = vi.spyOn(f.store, 'read'), grants = vi.spyOn(f.store, 'grant');
    await expect(new CurrentIdentity(f.store, f.store, f.clock).read(proof)).rejects.toBe(failure);
    expect(readFamily).toHaveBeenCalledExactlyOnceWith(proof.sessionId, proof.grantId);
    expect(session).not.toHaveBeenCalled(); expect(grants).not.toHaveBeenCalled();
  });
});

describe('authority TTL shorter than its operation catalogue', () => {
  it('refreshes an older source once instead of failing every new credential', async () => {
    const f = fixture(1000);
    const { proof } = await f.open();
    f.time(2000);
    f.oldCatalogue(0);
    const current = await f.authority.read(proof, 'project');
    expect(f.requests.map((one) => one.fresh)).toEqual([false, true]);
    expect(current.checkedAtMs).toBe(start + 2000);
    expect(current.expiresAtMs).toBe(start + 3000);
  });

  it('fails closed if the required fresh source is unavailable, without retrying it', async () => {
    const f = fixture(1000);
    const { proof } = await f.open();
    f.time(2000);
    f.oldCatalogue(0);
    f.failFresh();
    await expect(f.authority.read(proof, 'project')).rejects.toMatchObject({ status: 503 });
    expect(f.requests.map((one) => one.fresh)).toEqual([false, true]);
  });

  it('still rejects expired source data when decision caching is disabled', async () => {
    const f = fixture(0);
    const { proof } = await f.open();
    f.time(11000);
    f.oldCatalogue(0);
    f.retainExpired();
    await expect(f.authority.read(proof, 'project')).rejects.toMatchObject({ status: 503 });
    expect(f.requests.map((one) => one.fresh)).toEqual([true]);
  });
});

describe('bounded capabilities caches across APIs', () => {
  it('preserves the original expiry across two caches and never extends it through hits', async () => {
    const f = fixture();
    const { proof } = await f.open();
    expect((await f.rootCache.read(proof, 'project')).expiresAtMs).toBe(start + 10_000);
    f.time(9000);
    const downstream = new CurrentProjectAccessCache(f.rootCache, f.clock);
    const held = await downstream.read(proof, 'project');
    expect(held.accessRevision).toBe(0);
    expect(held.checkedAtMs).toBe(start);
    expect(held.expiresAtMs).toBe(start + 10_000);
    f.rights([]);
    f.time(9999);
    expect((await downstream.read(proof, 'project')).may.length).toBeGreaterThan(0);
    f.time(10_000);
    expect(await downstream.read(proof, 'project')).toMatchObject({ accessRevision: 1, may: [], checkedAtMs: start + 10_000, expiresAtMs: start + 20_000 });
    expect(f.requests).toHaveLength(2);
  });

  it('caches empty rights without prolonging their original deadline', async () => {
    const f = fixture();
    f.rights([]);
    const { proof } = await f.open();
    expect((await f.rootCache.read(proof, 'project')).may).toEqual([]);
    f.rights([{ projectId: 'project', permission: 'content.read', scopeId: 'common' }]);
    f.time(9000);
    expect((await f.rootCache.read(proof, 'project')).may).toEqual([]);
    f.time(10_000);
    expect((await f.rootCache.read(proof, 'project')).may).toHaveLength(1);
  });

  it('returns 503 after cache expiry on outage and 401 for an expired pass before lookup', async () => {
    const f = fixture();
    const { proof } = await f.open();
    await f.rootCache.read(proof, 'project');
    f.fail();
    f.time(9999);
    expect((await f.rootCache.read(proof, 'project')).may.length).toBeGreaterThan(0);
    f.time(10_000);
    await expect(f.rootCache.read(proof, 'project')).rejects.toMatchObject({ status: 503 });
    f.time(600_000);
    const reads = f.requests.length;
    await expect(f.rootCache.read(proof, 'project')).rejects.toMatchObject({ status: 401 });
    expect(f.requests).toHaveLength(reads);
  });

  it('clips capability lifetime to the earlier catalogue deadline instead of stacking TTLs', async () => {
    const f = fixture();
    const { proof } = await f.open();
    f.time(9000);
    f.oldCatalogue(0);
    expect((await f.rootCache.read(proof, 'project')).expiresAtMs).toBe(start + 10_000);
    f.time(10_000);
    f.fail();
    await expect(f.rootCache.read(proof, 'project')).rejects.toMatchObject({ status: 503 });
  });

  it('forces fresh source reads for TTL zero and does not let another layer cache the result', async () => {
    const f = fixture(0);
    const { proof } = await f.open();
    const downstream = new CurrentProjectAccessCache(f.rootCache, f.clock);
    expect((await downstream.read(proof, 'project')).cacheable).toBe(false);
    f.rights([]);
    f.time(1);
    expect((await downstream.read(proof, 'project')).may).toEqual([]);
    expect(f.requests).toHaveLength(2);
    expect(f.requests.every((one) => one.fresh)).toBe(true);
  });

  it('bypasses an older upstream cache when the caller configures a shorter TTL', async () => {
    const f = fixture();
    const { proof } = await f.open();
    const downstream = new CurrentProjectAccessCache(f.rootCache, f.clock, 1000);
    await downstream.read(proof, 'project');
    f.rights([]);
    f.time(1000);
    expect((await downstream.read(proof, 'project')).may).toEqual([]);
    expect(f.requests.at(-1)?.fresh).toBe(true);
  });

  it('bounds cache size, returns copies and keeps different projects isolated', async () => {
    const f = fixture();
    const { proof } = await f.open();
    const small = new CurrentProjectAccessCache(f.authority, f.clock, 10_000, 1);
    const value = await small.read(proof, 'project');
    (value.may as IProjectAllowance[]).splice(0);
    (value as { accessRevision: number }).accessRevision = 900;
    expect((await small.read(proof, 'project')).accessRevision).toBe(0);
    expect((await small.read(proof, 'project')).may.length).toBeGreaterThan(0);
    await small.read(proof, 'another');
    await small.read(proof, 'project');
    expect(f.requests).toHaveLength(3);
  });

  it('observes family revocation by the original deadline without extending cached access', async () => {
    const f = fixture();
    const { proof } = await f.open();
    await f.rootCache.read(proof, 'project');
    f.time(5000);
    await f.store.revoke(proof.sessionId, proof.personId, (start + 5000) / 1000);
    f.time(9999);
    expect((await f.rootCache.read(proof, 'project')).may.length).toBeGreaterThan(0);
    f.time(10_000);
    await expect(f.rootCache.read(proof, 'project')).rejects.toMatchObject({ status: 401 });
  });

  it('rejects a response for another caller, project or far-future source epoch', async () => {
    const f = fixture();
    const { proof } = await f.open();
    const current = await f.authority.read(proof, 'project');
    for (const changed of [{ personId: 'someone-else' }, { projectId: 'another-project' }, { checkedAtMs: start + 5_001 },
      { may: [{ projectId: 'another-project', permission: '*', scopeId: '*' }] }]) {
      const cache = new CurrentProjectAccessCache({ read: () => Promise.resolve({ ...current, ...changed }) }, f.clock);
      await expect(cache.read(proof, 'project')).rejects.toMatchObject({ status: 503 });
    }
  });

  it('normalizes bounded cross-isolate clock skew without extending capability TTL', async () => {
    const f = fixture();
    const { proof } = await f.open();
    // Upstream project source slightly ahead of authority clock (+50ms): accepted and clamped.
    f.oldCatalogue(50);
    const fromSkewedSource = await f.authority.read(proof, 'project');
    expect(fromSkewedSource.checkedAtMs).toBe(start);
    expect(fromSkewedSource.expiresAtMs).toBe(start + 10_000);
    // Upstream project source beyond max clock skew (+5001ms): rejected fail-closed.
    f.oldCatalogue(5_001);
    await expect(f.authority.read(proof, 'project')).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE', status: 503 });
    // Consumer cache receiving response stamped +50ms ahead: clamped, cacheable, expires on exact remaining TTL.
    let reads = 0;
    const skewedUpstream = {
      read: () => {
        reads += 1;
        return Promise.resolve({ ...fromSkewedSource, checkedAtMs: start + 50, expiresAtMs: start + 10_050 });
      },
    };
    const cache = new CurrentProjectAccessCache(skewedUpstream, f.clock);
    const cached = await cache.read(proof, 'project');
    expect(cached.checkedAtMs).toBe(start);
    expect(cached.expiresAtMs).toBe(start + 10_000);
    f.time(9_999);
    expect((await cache.read(proof, 'project')).checkedAtMs).toBe(start);
    expect(reads).toBe(1);
    f.time(10_000);
    await expect(new CurrentProjectAccessCache({ read: () => Promise.resolve({ ...fromSkewedSource, checkedAtMs: start + 10_000 + 5_001, expiresAtMs: start + 20_000 }) }, f.clock).read(proof, 'project')).rejects.toMatchObject({ status: 503 });
  });
});


describe('primary access revision witness', () => {
  it('accepts the largest safe primary revision without changing a delegated kind, floor or deadline', async () => {
    const f = fixture();
    const { proof } = await f.open('program');
    const floor = [{ projectId: 'project', permission: 'content.read', scopeId: 'blog' }];
    const delegated = await f.delegate(proof, floor);
    f.revision(Number.MAX_SAFE_INTEGER);
    const current = await f.rootCache.read(delegated, 'project');
    expect(current).toMatchObject({ accessRevision: Number.MAX_SAFE_INTEGER, kind: 'delegated', grantId: delegated.grantId,
      tokenId: delegated.tokenId, may: floor, checkedAtMs: start, expiresAtMs: start + 10_000 });
    f.time(9000);
    const downstream = new CurrentProjectAccessCache(f.rootCache, f.clock);
    expect(await downstream.read(delegated, 'project')).toEqual(current);
    f.time(10_000);
    f.fail();
    await expect(downstream.read(delegated, 'project')).rejects.toMatchObject({ status: 503 });
  });

  it.each([undefined, null, -1, 0.5, '1', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects malformed primary revision %s', async (revision) => {
    const f = fixture();
    const { proof } = await f.open();
    f.revision(revision);
    await expect(f.authority.read(proof, 'project')).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE', status: 503 });
  });

  it('never substitutes a fresh source revision for an invalid aged cached response', async () => {
    const f = fixture();
    const { proof } = await f.open();
    const valid = await f.authority.read(proof, 'project');
    let reads = 0;
    f.time(2000);
    const cache = new CurrentProjectAccessCache({ read: () => {
      reads += 1;
      return Promise.resolve({ ...valid, accessRevision: undefined } as never);
    } }, f.clock, 1000);
    await expect(cache.read(proof, 'project')).rejects.toMatchObject({ status: 503 });
    expect(reads).toBe(1);
  });

  it('rejects an invalid fresh revision after a shorter-TTL refresh and retains no old witness', async () => {
    const f = fixture();
    const { proof } = await f.open();
    const valid = await f.authority.read(proof, 'project');
    f.time(2000);
    const reads: boolean[] = [];
    const cache = new CurrentProjectAccessCache({ read: (_proof, _project, options) => {
      reads.push(options?.fresh === true);
      return Promise.resolve(options?.fresh ? { ...valid, accessRevision: undefined } as never : valid);
    } }, f.clock, 1000);
    await expect(cache.read(proof, 'project')).rejects.toMatchObject({ status: 503 });
    expect(reads).toEqual([false, true]);
  });
});

describe('coherent private mutation authorization', () => {
  it('reads exactly one fresh snapshot and retains its source deadline when decision TTL is zero', async () => {
    const f = fixture(0);
    const { proof } = await f.open('program');
    const result = await f.authority.readForMutation(proof, 'project');
    expect(f.requests.map((one) => one.fresh)).toEqual([true]);
    expect(result.current).toMatchObject({ kind: 'program', checkedAtMs: start, expiresAtMs: start, cacheable: false });
    expect(result.sourceExpiresAtMs).toBe(start + 10_000);
    expect(result.catalogue).toEqual({ sourceKey: 'c'.repeat(64), sourceGeneration: 1, revision: 1, hash: 'd'.repeat(64) });
    expect(result.current).not.toHaveProperty('sourceExpiresAtMs');
    expect(result.current).not.toHaveProperty('catalogue');
  });
});

describe('concurrent expiry of verified decisions', () => {
  it('cannot repopulate an old decision after a forced denial', async () => {
    const f = fixture();
    const { proof } = await f.open();
    const prior = await f.authority.read(proof, 'project');
    const pending = Promise.withResolvers<typeof prior>();
    const old = f.rootCache.readUsing(proof, 'project', { read: () => pending.promise });
    f.rights([]);
    const fresh = await f.rootCache.read(proof, 'project', { fresh: true });
    expect(fresh.may).toEqual([]);
    pending.resolve(prior);
    await old;
    expect(await f.rootCache.read(proof, 'project')).toEqual(fresh);
  });

  it('uses the waiting request’s own authority after a failed or uncacheable load', async () => {
    const f = fixture();
    const { proof } = await f.open();
    const prior = await f.authority.read(proof, 'project');
    for (const failed of [true, false]) {
      const cache = new CurrentProjectAccessCache(null, f.clock);
      const pending = Promise.withResolvers<typeof prior>();
      const first = cache.readUsing(proof, 'project', { read: () => pending.promise });
      const own = vi.fn(() => Promise.resolve({ ...prior, may: [] }));
      const second = cache.readUsing(proof, 'project', { read: own });
      expect(own).not.toHaveBeenCalled();
      if (failed) {
        pending.reject(new IdentityError('IDENTITY_UNAVAILABLE'));
        await expect(first).rejects.toMatchObject({ status: 503 });
      } else {
        pending.resolve({ ...prior, cacheable: false });
        await first;
      }
      expect((await second).may).toEqual([]);
      expect(own).toHaveBeenCalledTimes(1);
    }
  });

  it('rechecks the proof after waiting and separates projects and token identities', async () => {
    const f = fixture();
    const { proof } = await f.open();
    const another = await f.open();
    const prior = await f.authority.read(proof, 'project');
    const pending = Promise.withResolvers<typeof prior>();
    const first = f.rootCache.readUsing(proof, 'project', { read: () => pending.promise });
    const other = vi.fn(() => Promise.reject(new IdentityError('FORBIDDEN')));
    const checks = [
      f.rootCache.readUsing(proof, 'other', { read: other }),
      f.rootCache.readUsing(another.proof, 'project', { read: other }),
    ];
    expect(other).toHaveBeenCalledTimes(2);
    await Promise.allSettled(checks);
    const later = f.rootCache.readUsing(proof, 'project', { read: other });
    pending.resolve(prior);
    await first;
    f.time(proof.expiresAt * 1000 - f.clock());
    await expect(later).rejects.toMatchObject({ code: 'INVALID_PASS' });
    expect(other).toHaveBeenCalledTimes(2);
  });
});
