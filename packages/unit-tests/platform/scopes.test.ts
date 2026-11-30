import { describe, expect, it } from 'vitest';
import { handleScopes, SCOPES_PATH } from '../../host-platform/src/host-platform';
import { MemoryRegistry, ProjectScopeRegistry } from '../../tenancy/src/tenancy';
import type { IScopesHere } from '../../host-platform/src/host-platform';
import { SITE_PERMISSIONS } from '../../content/src/permissionCatalogue';

async function fixture() {
  const registry = new MemoryRegistry();
  const owner = await registry.signIn({ issuer: 'test', subject: 'owner', login: 'Owner' });
  await registry.setProjectLimit(owner, 1);
  const made = await registry.create({ subdomain: 'scopes', owner });
  if (!made.ok) throw new Error(made.message);
  const id = made.project.id;
  const here: IScopesHere = { state: () => registry.roleState(id), scopes: () => registry.scopes(id), permissions: () => Promise.resolve([...SITE_PERMISSIONS]),
    change: (revision, actor, change, operations) => new ProjectScopeRegistry(registry, operations).change(id, revision, actor, change) };
  const post = async (change: unknown, headers: Record<string, string> = {}, extra = {}) => handleScopes(new Request(`https://site.test${SCOPES_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ revision: (await registry.roleState(id))!.revision, change, ...extra }) }), here, { userId: owner.id });
  return { registry, owner, id, here, post };
}

describe('scope management HTTP', () => {
  it('lists permission-specific affordances and saves only explicit scope fields', async () => {
    const f = await fixture();
    const list = await handleScopes(new Request(`https://site.test${SCOPES_PATH}`), f.here, { userId: f.owner.id });
    expect(list.headers.get('cache-control')).toBe('no-store');
    expect(await list.json()).toMatchObject({ create: true, scopes: [{ id: 'common', manage: true }] });
    expect(await (await f.post({ do: 'create', fields: { title: 'Blog' } })).json()).toMatchObject({ scope: { title: 'Blog' } });
    expect((await f.post({ do: 'create', fields: { title: 'BLOG' } })).status).toBe(409);
    const bounded = await handleScopes(new Request(`https://site.test${SCOPES_PATH}`), f.here, { userId: f.owner.id, ceiling: [{ projectId: f.id, permission: 'content.read', scopeId: 'common' }] });
    expect(await bounded.json()).toMatchObject({ create: false, scopes: [{ manage: false }, { manage: false }] });
  });

  it('rejects forged actors, cross-origin changes and oversized or malformed bodies', async () => {
    const f = await fixture();
    const change = { do: 'create', fields: { title: 'Blog' } };
    expect((await f.post(change, { origin: 'https://another.test' })).status).toBe(403);
    expect((await f.post(change, { 'sec-fetch-site': 'same-site' })).status).toBe(403);
    expect((await f.post(change, {}, { actor: { userId: f.owner.id } })).status).toBe(400);
    expect((await f.post({ ...change, personId: f.owner.id })).status).toBe(400);
    expect((await f.post({ do: 'create', fields: { title: 'x'.repeat(9000) } })).status).toBe(400);
    expect((await f.post({ do: 'update', scopeId: 'common', scopeRevision: 1, fields: { title: 'Shared', id: 'different' } })).status).toBe(400);
    expect(await f.registry.scopes(f.id)).toHaveLength(1);
    expect((await handleScopes(new Request(`https://site.test${SCOPES_PATH}`), f.here, { userId: 'stranger' })).status).toBe(403);
  });
});
