import { describe, expect, it, vi } from 'vitest';
import { CurrentProjectAccess, CurrentProjectAccessCache, AccessKeyRepository, AccessPassPolicy, AccessPassVerifier, IdentitySessionManager, MemoryIdentitySessions } from '../../identity/src/identity';
import { RegistryProjectAuthorization } from '../../host-platform/src/host-platform';
import { ProjectPermissionCatalogues } from '../../host-platform/src/permissions/projectPermissions';
import { MemoryRegistry } from '../../tenancy/src/tenancy';
import { exportJWK, generateKeyPair } from 'jose';
import type { IStoreConnector } from '../../stores/src/stores';

async function fixture(ttl = 10_000) {
  let now = 1_800_000_000_000;
  let fail = false;
  let calls = 0;
  const registry = new MemoryRegistry();
  const alice = await registry.signIn({ issuer: 'https://oidc.test/', subject: 'alice', login: 'alice' });
  await registry.setProjectLimit(alice, 1);
  const made = await registry.create({ subdomain: 'project', owner: alice, status: 'active' });
  if (!made.ok) throw new Error('fixture project');
  const providers: IStoreConnector[] = [{ name: 'platform', source: 'platform', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://platform.test/' } }];
  const catalogue = new ProjectPermissionCatalogues(() => {
    calls += 1;
    return Promise.resolve(fail ? new Response(null, { status: 503 }) : Response.json({ version: 1, palettes: {} }));
  }, () => now);
  const projects = new RegistryProjectAuthorization(registry, () => providers, catalogue, () => now);
  const keys = new AccessKeyRepository({ keys: [{ ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'test' }] }, 'test');
  const policy = new AccessPassPolicy({ issuer: 'https://auth.test', audience: 'mosetta:test' });
  const store = new MemoryIdentitySessions();
  const tokens = await new IdentitySessionManager(policy, keys, store, () => Math.floor(now / 1000)).open({ personId: alice.id, kind: 'session', label: 'Browser' });
  const proof = await new AccessPassVerifier(policy, new AccessKeyRepository(keys.jwks()), () => Math.floor(now / 1000)).verify(tokens.accessToken);
  const cache = new CurrentProjectAccessCache(new CurrentProjectAccess(store, store, projects, () => now, ttl), () => now, ttl);
  return { registry, projectId: made.project.id, alice, catalogue, providers, projects, proof, cache,
    now: () => now, calls: () => calls, time: (offset: number) => {
      now = 1_800_000_000_000 + offset;
    }, fail: () => {
      fail = true;
    } };
}

describe('authoritative registry project authorization', () => {
  it('expands only verified members and preserves an older catalogue deadline', async () => {
    const f = await fixture();
    await f.catalogue.read(f.providers);
    f.time(9000);
    const current = await f.cache.read(f.proof, f.projectId);
    expect(current.accessRevision).toBe((await f.registry.roleState(f.projectId))!.revision);
    expect(current.may).toEqual([{ projectId: f.projectId, permission: '*', scopeId: '*' }]);
    expect(current.checkedAtMs).toBe(1_800_000_000_000);
    expect(current.expiresAtMs).toBe(1_800_000_010_000);
    expect(f.calls()).toBe(1);
    const stranger = await f.projects.read('stranger', f.projectId, false);
    expect(stranger.may).toEqual([]);
    f.fail();
    f.time(10_000);
    await expect(f.cache.read(f.proof, f.projectId)).rejects.toMatchObject({ status: 503 });
  });

  it('bypasses the catalogue cache for each TTL-zero authorization', async () => {
    const f = await fixture(0);
    await f.catalogue.read(f.providers);
    expect(f.calls()).toBe(1);
    await f.cache.read(f.proof, f.projectId);
    expect(f.calls()).toBe(2);
    f.fail();
    await expect(f.cache.read(f.proof, f.projectId)).rejects.toMatchObject({ status: 503 });
    expect(f.calls()).toBe(3);
  });

  it('rejects a missing primary project without inventing a revision or reading palette stores', async () => {
    const f = await fixture();
    await expect(f.projects.read(f.alice.id, 'missing', false)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE', status: 503 });
    expect(f.calls()).toBe(0);
  });
});


describe('primary registry access revision', () => {
  it.each([0, 17, Number.MAX_SAFE_INTEGER])('carries the actual roleState revision %s through current access', async (revision) => {
    const f = await fixture();
    const state = await f.registry.roleState(f.projectId, [f.alice.id]);
    vi.spyOn(f.registry, 'roleState').mockResolvedValue({ ...state!, revision });
    expect((await f.projects.read(f.alice.id, f.projectId, false)).accessRevision).toBe(revision);
    expect((await f.cache.read(f.proof, f.projectId)).accessRevision).toBe(revision);
  });

  it.each([undefined, null, -1, 0.5, '1', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects invalid roleState revision %s before palette I/O', async (revision) => {
    const f = await fixture();
    const state = await f.registry.roleState(f.projectId, [f.alice.id]);
    vi.spyOn(f.registry, 'roleState').mockResolvedValue({ ...state!, revision: revision as number });
    await expect(f.projects.read(f.alice.id, f.projectId, false)).rejects.toMatchObject({ status: 503 });
    expect(f.calls()).toBe(0);
  });

  it('observes a real registry revision change only after current-access revalidation', async () => {
    const f = await fixture();
    const first = await f.cache.read(f.proof, f.projectId);
    const made = await f.registry.createScope(f.projectId, { title: 'Blog', description: '' });
    expect(made.ok).toBe(true);
    const state = await f.registry.roleState(f.projectId, [f.alice.id]);
    expect(state!.revision).toBeGreaterThan(first.accessRevision);
    f.time(9000);
    expect((await f.cache.read(f.proof, f.projectId)).accessRevision).toBe(first.accessRevision);
    f.time(10_000);
    const fresh = await f.cache.read(f.proof, f.projectId);
    expect(fresh.accessRevision).toBe(state!.revision);
    expect(fresh.scopeIds.length).toBe(first.scopeIds.length + 1);
    expect(first.expiresAtMs).toBe(1_800_000_010_000);
  });
});

it('limits index checks to the selected authorization call and preserves the shared catalogue deadline', async () => {
  const f = await fixture();
  const fetchIndex = vi.fn(() => Promise.resolve(Response.json({ version: 1, palettes: {} }, { headers: { ETag: '"v1"' } })));
  const shared = new ProjectPermissionCatalogues(fetchIndex, f.now);
  const match = vi.fn(() => Promise.resolve(true));
  const projects = new RegistryProjectAuthorization(f.registry, () => f.providers, shared, f.now, undefined, match);
  const read = (fresh: boolean) => projects.read(f.alice.id, f.projectId, fresh);
  const first = await shared.snapshot(f.providers, [], true);
  f.time(9_000);
  expect((await read(false)).expiresAtMs).toEqual(first.expiresAtMs);
  expect(match).not.toHaveBeenCalled();
  f.time(10_000);
  const renewed = await read(false);
  expect(renewed.checkedAtMs).toEqual(f.now());
  expect(renewed.expiresAtMs).toEqual(f.now() + 10_000);
  expect(match).toHaveBeenCalledTimes(1);
  expect(fetchIndex).toHaveBeenCalledTimes(1);
  await read(true);
  expect(match).toHaveBeenCalledTimes(2);
  await shared.snapshot(f.providers, [], true);
  expect(match).toHaveBeenCalledTimes(2);
  expect(fetchIndex).toHaveBeenCalledTimes(2);
  match.mockRejectedValueOnce(new Error('unavailable'));
  await expect(read(true)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
  expect(fetchIndex).toHaveBeenCalledTimes(2);
  match.mockResolvedValueOnce(false);
  await read(false);
  expect(fetchIndex).toHaveBeenCalledTimes(3);
});
