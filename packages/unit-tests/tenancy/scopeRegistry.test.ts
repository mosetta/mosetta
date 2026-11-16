import { describe, expect, it } from 'vitest';
import { CachedRegistry, MemoryRegistry, ProjectScopeRegistry, SqlRegistry } from '../../tenancy/src/tenancy';
import type { IProjectRegistry, TScopeChange } from '../../tenancy/src/tenancy';
import { SITE_PERMISSIONS } from '../../content/src/permissionCatalogue';
import { assignRole, roleChange } from './roleSetup';
import { d1Like, migrated } from './sqlite';

const adapters: [string, () => IProjectRegistry][] = [
  ['memory', () => new MemoryRegistry()], ['SQL', () => new SqlRegistry(d1Like(migrated()))],
  ['cached SQL', () => new CachedRegistry(new SqlRegistry(d1Like(migrated())))],
];

describe.each(adapters)('authorized scope changes in %s', (_name, make) => {
  async function fixture() {
    const registry = make();
    const owner = await registry.signIn({ issuer: 'github', subject: '1', login: 'owner' });
    const editor = await registry.signIn({ issuer: 'github', subject: '2', login: 'editor' });
    await registry.setProjectLimit(owner, 1);
    const made = await registry.create({ subdomain: 'scoped', owner });
    if (!made.ok) throw new Error(made.message);
    const id = made.project.id;
    await assignRole(registry, id, editor);
    const port = new ProjectScopeRegistry(registry, SITE_PERMISSIONS);
    const change = async (userId: string, input: TScopeChange) => port.change(id, (await registry.roleState(id))!.revision, { userId }, input);
    return { registry, owner, editor, id, port, change };
  }

  it('creates a stable scope without assigning its creator any additional role', async () => {
    const f = await fixture();
    const before = await f.registry.members(f.id);
    const result = await f.change(f.owner.id, { do: 'create', fields: { title: ' Blog ', description: ' News ' } });
    expect(result).toMatchObject({ ok: true, scope: { title: 'Blog', description: 'News', revision: 1 } });
    expect(await f.registry.members(f.id)).toEqual(before);
    expect((await f.registry.scopes(f.id)).map((scope) => scope.title)).toEqual(['Common', 'Blog']);
    expect(await f.change(f.editor.id, { do: 'create', fields: { title: 'Hidden' } })).toMatchObject({ ok: false, code: 'NOT_ALLOWED' });
  });

  it('separates managing Blog, creating scopes, and changing Common', async () => {
    const f = await fixture();
    const created = await f.registry.createScope(f.id, { title: 'Blog' });
    if (!created.ok) throw new Error(created.code);
    const blog = created.scope.id;
    await roleChange(f.registry, f.id, f.owner, { do: 'define', role: { projectId: f.id, id: 'scope-manager', title: 'Blog settings', includes: [], allowances: [{ permission: 'scopes.manage', scopeId: blog }] } });
    await assignRole(f.registry, f.id, f.editor, 'scope-manager');
    expect(await f.change(f.editor.id, { do: 'update', scopeId: blog, scopeRevision: 1, fields: { title: 'News' } })).toMatchObject({ ok: true, scope: { id: blog, title: 'News' } });
    expect(await f.change(f.editor.id, { do: 'update', scopeId: 'common', scopeRevision: 1, fields: { title: 'Taken' } })).toMatchObject({ code: 'NOT_ALLOWED' });
    expect(await f.change(f.editor.id, { do: 'create', fields: { title: 'More' } })).toMatchObject({ code: 'NOT_ALLOWED' });
    const revision = (await f.registry.roleState(f.id))!.revision;
    expect(await f.port.change(f.id, revision, { userId: f.owner.id, ceiling: [{ projectId: f.id, permission: 'content.read', scopeId: blog }] },
      { do: 'update', scopeId: blog, scopeRevision: 2, fields: { title: 'Wider owner key' } })).toMatchObject({ code: 'NOT_ALLOWED' });
  });

  it('refuses both a stale form and a race after the authorization snapshot', async () => {
    const f = await fixture();
    const state = (await f.registry.roleState(f.id))!;
    await f.registry.updateScope(f.id, 'common', 1, { title: 'Shared' });
    expect(await f.port.change(f.id, state.revision, { userId: f.owner.id }, { do: 'create', fields: { title: 'Stale form' } })).toMatchObject({ code: 'CONFLICT' });
    const raced = new ProjectScopeRegistry({
      roleState: (project, candidates) => f.registry.roleState(project, candidates), scopes: (project) => f.registry.scopes(project), scope: (project, scope) => f.registry.scope(project, scope),
      createScope: async (project, fields, revision) => {
        await f.registry.updateScope(project, 'common', 2, { title: 'Another tab' });
        return f.registry.createScope(project, fields, revision);
      }, updateScope: (project, scope, revision, fields, accessRevision) => f.registry.updateScope(project, scope, revision, fields, accessRevision),
    }, SITE_PERMISSIONS);
    expect(await raced.change(f.id, (await f.registry.roleState(f.id))!.revision, { userId: f.owner.id }, { do: 'create', fields: { title: 'Race' } })).toMatchObject({ code: 'CONFLICT' });
    expect((await f.registry.scopes(f.id)).some((scope) => scope.title === 'Race')).toBe(false);
  });

  it('guards update against access changes even when the scope version itself stayed the same', async () => {
    const f = await fixture();
    const before = (await f.registry.roleState(f.id))!;
    await assignRole(f.registry, f.id, f.editor, 'owner');
    expect(await f.registry.updateScope(f.id, 'common', 1, { title: 'Old authorization' }, before.revision)).toMatchObject({ code: 'CONFLICT' });
    expect(await f.registry.scope(f.id, 'common')).toMatchObject({ title: 'Common', revision: 1 });
    const revision = (await f.registry.roleState(f.id))!.revision;
    const results = await Promise.all(['First', 'Second'].map((title) => f.port.change(f.id, revision, { userId: f.owner.id }, { do: 'update', scopeId: 'common', scopeRevision: 1, fields: { title } })));
    expect(results.filter((one) => one.ok)).toHaveLength(1);
    expect(results.filter((one) => !one.ok)).toEqual([{ ok: false, code: 'CONFLICT' }]);
  });
});
