import { describe, expect, it } from 'vitest';
import { PermissionCatalogue, SITE_PERMISSIONS } from '../../content/src/permissionCatalogue';
import { handleMembers, MEMBERS_PATH } from '../../host-platform/src/host-platform';
import type { IMembersHere } from '../../host-platform/src/host-platform';
import { MemoryRegistry } from '../../tenancy/src/tenancy';
import { assignRole, roleChange } from '../tenancy/roleSetup';

async function site() {
  const registry = new MemoryRegistry();
  const ann = await registry.signIn({ issuer: 'github', subject: '1', login: 'ann' });
  const bob = await registry.signIn({ issuer: 'github', subject: '2', login: 'bob' });
  await registry.setProjectLimit(ann, 1);
  const made = await registry.create({ subdomain: 'acme', owner: ann });
  if (!made.ok) throw new Error(made.message);
  const id = made.project.id;
  await assignRole(registry, id, bob);
  const here: IMembersHere = {
    state: () => registry.roleState(id), members: () => registry.members(id), scopes: () => registry.scopes(id),
    permissions: () => Promise.resolve(new PermissionCatalogue().entries()),
    change: (revision, actor, change, operations) => registry.changeRoles(id, revision, actor, change, operations),
  };
  const as = (userId: string, body?: unknown) => handleMembers(new Request(`https://site.test${MEMBERS_PATH}`, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }), here, { userId });
  const post = async (userId: string, change: unknown) => as(userId, { revision: (await registry.roleState(id))!.revision, change });
  return { registry, id, ann, bob, here, as, post };
}

describe('the role-management HTTP door', () => {
  it('shows whole assignments, explicit role definitions, scopes and independent management capabilities', async () => {
    const { as, ann, bob } = await site();
    const owner = await (await as(ann.id)).json() as { revision: number; manage: boolean; assign: boolean; roles: { id: string; allowances: unknown[] }[] };
    expect(owner).toMatchObject({ manage: true, assign: true });
    expect(owner.revision).toBeGreaterThan(0);
    expect(owner.roles.find((role) => role.id === 'editor')!.allowances).toHaveLength(3);
    expect(await (await as(bob.id)).json()).toMatchObject({ manage: false, assign: false });
  });

  it('refuses Editor writes, legacy grant bodies and per-assignment scopes', async () => {
    const { post, as, ann, bob } = await site();
    expect((await post(bob.id, { do: 'assign', userId: bob.id, roleId: 'owner' })).status).toBe(403);
    expect((await as(ann.id, { do: 'grant', person: { login: 'somebody' }, role: 'owner' })).status).toBe(400);
    expect((await post(ann.id, { do: 'assign', userId: bob.id, roleId: 'owner', where: 'pages/blog/*' })).status).toBe(400);
  });

  it('creates and assigns a scope-specific role, requiring explicit cleanup before deletion', async () => {
    const { registry, id, post, ann, bob } = await site();
    const created = await registry.createScope(id, { title: 'Blog' });
    if (!created.ok) throw new Error(created.code);
    const role = { projectId: id, id: 'blog-reviewer', title: 'Blog Reviewer', includes: [], allowances: [{ permission: 'content.read', scopeId: created.scope.id }] };
    expect((await post(ann.id, { do: 'define', role })).status).toBe(200);
    expect((await post(ann.id, { do: 'assign', userId: bob.id, roleId: role.id })).status).toBe(200);
    const blocked = await post(ann.id, { do: 'delete', roleId: role.id });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: { code: 'ROLE_IN_USE', uses: [{ kind: 'member', userId: bob.id }] } });
    await post(ann.id, { do: 'revoke', userId: bob.id, roleId: role.id });
    expect((await post(ann.id, { do: 'delete', roleId: role.id })).status).toBe(200);
  });

  it('returns a conflict for an outdated form and keeps the final owner', async () => {
    const { registry, id, post, as, ann, bob } = await site();
    const before = (await registry.roleState(id))!;
    await registry.updateScope(id, 'common', 1, { title: 'Shared' });
    const conflict = await as(ann.id, { revision: before.revision, change: { do: 'assign', roleId: 'owner', userId: bob.id } });
    expect(conflict.status).toBe(409);
    expect((await post(ann.id, { do: 'remove-member', userId: ann.id })).status).toBe(409);
    expect((await registry.members(id)).filter((member) => member.roleId === 'owner')).toHaveLength(1);
  });

  it('cannot expand assigned holders through an included role without assignment authority', async () => {
    const { registry, id, post, ann, bob } = await site();
    const role = { projectId: id, id: 'manager', title: 'Manager', includes: [], allowances: ['roles.manage', 'content.read', 'content.edit', 'content.publish'].map((permission) => ({ permission, scopeId: 'common' })) };
    await roleChange(registry, id, ann, { do: 'define', role });
    await assignRole(registry, id, bob, role.id);
    const third = await registry.signIn({ issuer: 'github', subject: '3', login: 'cat' });
    await assignRole(registry, id, third);
    const next = { ...(await registry.roles(id)).find((one) => one.id === 'editor')!, allowances: [{ permission: 'content.read', scopeId: 'common' }] };
    expect((await post(bob.id, { do: 'define', role: next })).status).toBe(403);
    expect(SITE_PERMISSIONS.some((one) => one.name === 'roles.assign')).toBe(true);
  });
});
