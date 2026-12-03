import { describe, expect, it } from 'vitest';
import { ProjectPermissionCatalogues, ProjectPermissionsUnavailable } from '../../host-platform/src/permissions/projectPermissions';
import { peopleOf } from './peopleFixture';
import { mayThere } from '../../host-platform/src/platform';
import { PermissionCatalogue } from '../../content/src/permissionCatalogue';
import { MemoryRegistry } from '../../tenancy/src/tenancy';
import type { IStoreConnector } from '../../stores/src/stores';
import { threeTierResponseFor } from '../catalogFixture';

const approval = { name: 'reviews.approve', title: 'Approve', about: 'Approve reviewed content', target: 'resource' as const };
const descriptor = (brand: string, permissions: unknown[] = []) => ({
  id: `${brand}@1.0.0/__palette__/distribution`,
  reference: { namespace: brand, name: brand, type: 'distribution', version: '1.0.0' }, permissions,
});
const provider = (name: string): IStoreConnector => ({
  name, source: name, store: 'public-code', intent: 'read', connector: { transport: 'web', url: `https://${name}.test/` },
});

function fixture(ttlMs = 10_000) {
  let now = 0;
  const calls: string[] = [];
  const responses = new Map<string, (pathname: string) => Response>([
    ['platform.test', (pathname) => threeTierResponseFor(pathname, [descriptor('platform')])],
    ['reviews.test', (pathname) => threeTierResponseFor(pathname, [descriptor('reviews', [approval])])],
  ]);
  const reader = new ProjectPermissionCatalogues((input) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.pathname === '/index.json') calls.push(url.host);
    return Promise.resolve(responses.get(url.host)?.(url.pathname) ?? new Response(null, { status: 404 }));
  }, () => now, ttlMs);
  return { reader, calls, responses, clock: (at: number) => {
    now = at;
  }, providers: [provider('platform'), provider('reviews')] };
}

describe('the current permission catalogue of connected palettes', () => {
  it('merges the same ordered sources as the runner and rejects namespace replacement', async () => {
    const { reader, responses, providers } = fixture();
    responses.set('reviews.test', (p) => threeTierResponseFor(p, [descriptor('reviews', [approval]), descriptor('platform', [{ ...approval, name: 'platform.impersonate' }])]));
    const entries = await reader.read(providers);
    expect(entries).toContainEqual(approval);
    expect(entries.some(({ name }) => name === 'platform.impersonate')).toBe(false);
    expect(entries.some(({ name }) => name === 'content.read')).toBe(true);
  });

  it('also honors namespace ownership established by a private-only module', async () => {
    const { reader, responses, providers } = fixture();
    responses.set('platform-private.test', (p) => threeTierResponseFor(p, [{
      id: 'internal@1.0.0/admin/server', reference: { namespace: 'internal', type: 'server', version: '1.0.0' },
    }]));
    responses.set('reviews.test', (p) => threeTierResponseFor(p, [descriptor('reviews', [approval]), descriptor('internal', [{ ...approval, name: 'internal.operate' }])]));
    const privateSide = { ...provider('platform-private'), source: 'platform', store: 'private-code' as const };
    const entries = await reader.read([providers[0], privateSide, providers[1]]);
    expect(entries.some(({ name }) => name === 'internal.operate')).toBe(false);
    expect(entries).toContainEqual(approval);
  });

  it('uses a fixed deadline, returns copies and never falls back to expired definitions', async () => {
    const { reader, responses, providers, calls, clock } = fixture();
    const first = await reader.read(providers);
    first.splice(0);
    clock(9000);
    expect(await reader.read(providers)).toContainEqual(approval);
    expect(calls).toHaveLength(2);
    responses.set('reviews.test', () => new Response(null, { status: 503 }));
    clock(10_000);
    await expect(reader.read(providers)).rejects.toBeInstanceOf(ProjectPermissionsUnavailable);
    responses.set('reviews.test', (p) => threeTierResponseFor(p, [descriptor('reviews')]));
    expect((await reader.read(providers)).some(({ name }) => name === approval.name)).toBe(false);
  });

  it('changes the catalogue immediately when connections or switches change', async () => {
    const { reader, providers } = fixture();
    expect(await reader.read(providers)).toContainEqual(approval);
    expect((await reader.read(providers, ['reviews'])).some(({ name }) => name === approval.name)).toBe(false);
    expect((await reader.read([providers[0]])).some(({ name }) => name === approval.name)).toBe(false);
  });

  it('allows an unreleased attached palette but fails closed when the primary catalogue is missing', async () => {
    const { reader, responses, providers } = fixture();
    responses.delete('reviews.test');
    expect(await reader.read(providers)).toEqual(new PermissionCatalogue().entries());
    responses.delete('platform.test');
    await expect(reader.read([providers[0]])).rejects.toBeInstanceOf(ProjectPermissionsUnavailable);
  });

  it('rejects malformed catalogues with a non-cacheable 503 response', async () => {
    const { reader, responses, providers } = fixture();
    responses.set('reviews.test', (p) => threeTierResponseFor(p, [descriptor('reviews', [{ ...approval, target: 'any' }])]));
    const error = await reader.read(providers).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ProjectPermissionsUnavailable);
    const response = (error as ProjectPermissionsUnavailable).response();
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ error: { code: 'PERMISSIONS_UNAVAILABLE' } });
  });

  it('supports disabling the cache without a sliding or hidden second cache', async () => {
    const { reader, providers, calls } = fixture(0);
    await reader.read(providers);
    await reader.read(providers);
    expect(calls).toHaveLength(4);
  });

  it('uses the same catalogue to validate changes, expand roles and authorize project operations', async () => {
    const { reader, providers } = fixture();
    const registry = new MemoryRegistry();
    const owner = await registry.signIn({ issuer: 'oidc', subject: 'owner', login: 'owner' });
    const reviewer = await registry.signIn({ issuer: 'oidc', subject: 'reviewer', login: 'reviewer' });
    await registry.setProjectLimit(owner, 1);
    const made = await registry.create({ subdomain: 'reviews', owner });
    if (!made.ok) throw new Error(made.message);
    const id = made.project.id;
    const operations = await reader.read(providers);
    const role = { projectId: id, id: 'reviewer', title: 'Reviewer', includes: [], allowances: [
      { permission: approval.name, scopeId: 'common' }, { permission: 'palettes.manage', scopeId: '*' },
    ] };
    const change = async (command: Parameters<typeof registry.changeRoles>[3]) => registry.changeRoles(id, (await registry.roleState(id))!.revision, { userId: owner.id }, command, operations);
    expect(await change({ do: 'define', role })).toMatchObject({ ok: true });
    expect(await change({ do: 'assign', roleId: role.id, userId: reviewer.id })).toMatchObject({ ok: true });
    expect(peopleOf((await registry.roleState(id))!, operations).get(reviewer.id)).toContainEqual({ projectId: id, permission: approval.name, scopeId: 'common' });
    expect(await mayThere(registry, id, reviewer, 'palettes.manage', operations)).toBe(true);
    const disconnected = await reader.read(providers, ['reviews']);
    expect(peopleOf((await registry.roleState(id))!, disconnected).has(reviewer.id)).toBe(false);
    expect(await mayThere(registry, id, reviewer, 'palettes.manage', disconnected)).toBe(false);
    expect(await mayThere(registry, id, owner, 'site.remove', disconnected)).toBe(true);
  });
});
