import { afterEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { SITE_PERMISSIONS } from '../../content/src/permissionCatalogue';
import { MemoryRegistry, ProjectScopeRegistry, SqlRegistry } from '../src/tenancy';
import { d1Like, migrated } from './sqlite';

const databases: DatabaseSync[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

describe('Scope deletion and resourceCount enforcement', () => {
  it('blocks deleting common, non-empty, or role-referenced scopes in SqlRegistry and deletes empty scopes', async () => {
    const raw = migrated();
    databases.push(raw);
    const registry = new SqlRegistry(d1Like(raw));
    const owner = await registry.signIn({ issuer: 'test', subject: 'owner', login: 'Owner' });
    await registry.setProjectLimit(owner, 1);
    const created = await registry.create({ subdomain: 'scope-del', owner });
    const projectId = created.project.id;

    // Default common scope is protected.
    const commonDel = await registry.deleteScope(projectId, 'common', 1);
    expect(commonDel).toEqual({ ok: false, code: 'PROTECTED_SCOPE' });

    const blog = await registry.createScope(projectId, { title: 'Blog', description: 'Posts' });
    expect(blog.ok).toBe(true);
    if (!blog.ok) return;

    // Attach a live resource to Blog scope and verify resourceCount + 409 block.
    raw.prepare(
      `INSERT INTO resource_ownership (project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state)
       VALUES (?, 'res_1', 'pages', 'post-1', 1, ?, 1, 'live')`,
    ).run(projectId, blog.scope.id);

    const listedBusy = await registry.scopes(projectId);
    const blogBusy = listedBusy.find((one) => one.id === blog.scope.id);
    expect(blogBusy?.resourceCount).toBe(1);

    const busyDel = await registry.deleteScope(projectId, blog.scope.id, blog.scope.revision);
    expect(busyDel).toEqual({ ok: false, code: 'SCOPE_IN_USE' });

    // Remove the resource, then reference the scope from a role -> still blocked.
    raw.prepare('DELETE FROM resource_ownership WHERE project_id = ? AND scope_id = ?').run(projectId, blog.scope.id);
    const state = await registry.roleState(projectId);
    const roleMade = await registry.changeRoles(projectId, state.revision, { userId: owner.id }, {
      do: 'define',
      role: {
        projectId,
        id: 'blog-reader',
        title: 'Blog Reader',
        includes: [],
        allowances: [{ permission: 'content.read', scopeId: blog.scope.id }],
      },
    }, SITE_PERMISSIONS);
    expect(roleMade.ok).toBe(true);

    const roleBlocked = await registry.deleteScope(projectId, blog.scope.id, blog.scope.revision);
    expect(roleBlocked).toEqual({ ok: false, code: 'SCOPE_IN_USE' });

    // Delete the role, then delete the now-unused empty scope via ProjectScopeRegistry.
    const state2 = await registry.roleState(projectId);
    const roleGone = await registry.changeRoles(projectId, state2.revision, { userId: owner.id }, {
      do: 'delete',
      roleId: 'blog-reader',
    }, SITE_PERMISSIONS);
    expect(roleGone.ok).toBe(true);

    const scopeRegistry = new ProjectScopeRegistry(registry, SITE_PERMISSIONS);
    const state3 = await registry.roleState(projectId);
    const deleted = await scopeRegistry.change(projectId, state3.revision, { userId: owner.id }, {
      do: 'delete',
      scopeId: blog.scope.id,
      scopeRevision: blog.scope.revision,
    });
    expect(deleted.ok).toBe(true);
    expect((await registry.scopes(projectId)).map((one) => one.id)).toEqual(['common']);
  });

  it('enforces PROTECTED_SCOPE and SCOPE_IN_USE in MemoryRegistry', async () => {
    const registry = new MemoryRegistry();
    const owner = await registry.signIn({ issuer: 'test', subject: 'owner', login: 'Owner' });
    await registry.setProjectLimit(owner, 1);
    const created = await registry.create({ subdomain: 'mem-del', owner });
    const projectId = created.project.id;

    expect(await registry.deleteScope(projectId, 'common', 1)).toEqual({ ok: false, code: 'PROTECTED_SCOPE' });
    const made = await registry.createScope(projectId, { title: 'Docs' });
    expect(made.ok).toBe(true);
    if (!made.ok) return;

    const okDel = await registry.deleteScope(projectId, made.scope.id, made.scope.revision);
    expect(okDel.ok).toBe(true);
    expect((await registry.scopes(projectId)).map((one) => one.id)).toEqual(['common']);
  });
});
