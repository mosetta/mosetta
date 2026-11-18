import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PermissionCatalogue, SITE_PERMISSIONS } from '../../content/src/permissionCatalogue';
import { CachedRegistry, MemoryRegistry, ProjectRoleChanges, REGISTRY_MIGRATIONS, SqlProjectRoleStore, SqlRegistry } from '../../tenancy/src/tenancy';
import type { IProjectRegistry, IProjectRoleState, TRoleChange } from '../../tenancy/src/tenancy';
import { steppingClock } from './registryContract';
import { d1Like, migrated, migrations } from './sqlite';

async function prepared(registry: IProjectRegistry) {
  const alice = await registry.signIn({ issuer: 'github', subject: '1', login: 'alice' });
  const bob = await registry.signIn({ issuer: 'github', subject: '2', login: 'bob' });
  await registry.setProjectLimit(alice, 1);
  const made = await registry.create({ subdomain: 'role-site', owner: alice });
  if (!made.ok) throw new Error(made.message);
  return { registry, projectId: made.project.id, alice, bob };
}

async function snapshot(registry: IProjectRegistry, projectId: string): Promise<IProjectRoleState> {
  const state = await registry.roleState(projectId);
  if (!state) throw new Error('missing project role state');
  return state;
}

async function changed(registry: IProjectRegistry, projectId: string, actorId: string, change: TRoleChange) {
  const state = await snapshot(registry, projectId);
  return registry.changeRoles(projectId, state.revision, { userId: actorId }, change, SITE_PERMISSIONS);
}

const adapters: [string, () => IProjectRegistry][] = [
  ['memory', () => new MemoryRegistry(steppingClock())],
  ['SQL', () => new SqlRegistry(d1Like(migrated()), steppingClock())],
  ['cached', () => new CachedRegistry(new MemoryRegistry(steppingClock()))],
];

describe.each(adapters)('role registry through %s', (_name, factory) => {
  it('creates initial roles and the owner assignment atomically with the project', async () => {
    const { registry, projectId, alice } = await prepared(factory());
    const state = await snapshot(registry, projectId);
    expect([...state.roles].sort((a, b) => a.id.localeCompare(b.id))).toEqual(new PermissionCatalogue().initialRoles(projectId).sort((a, b) => a.id.localeCompare(b.id)));
    expect(state).toMatchObject({ revision: 1, scopeIds: ['common'], members: [{ userId: alice.id, roleId: 'owner' }], humanIds: [alice.id] });
    expect(await registry.roleState('absent')).toBeNull();
  });

  it('cannot evade the project quota by keeping universal access through a differently named role', async () => {
    const { registry, projectId, alice } = await prepared(factory());
    const role = { projectId, id: 'steward', title: 'Steward', allowances: [], includes: ['owner'] };
    await changed(registry, projectId, alice.id, { do: 'define', role });
    await changed(registry, projectId, alice.id, { do: 'assign', userId: alice.id, roleId: role.id });
    expect(await changed(registry, projectId, alice.id, { do: 'revoke', userId: alice.id, roleId: 'owner' })).toMatchObject({ ok: true });
    expect(await registry.create({ subdomain: 'quota-bypass', owner: alice })).toMatchObject({ ok: false, code: 'LIMIT_REACHED' });
  });

  it('keeps assignments whole in every membership projection and invalidates cached lists', async () => {
    const { registry, projectId, alice, bob } = await prepared(factory());
    await registry.members(projectId);
    expect(await changed(registry, projectId, alice.id, { do: 'assign', userId: bob.id, roleId: 'editor' })).toMatchObject({ ok: true });
    expect((await registry.members(projectId)).find((member) => member.user.id === bob.id)).toMatchObject({ roleId: 'editor' });
    expect((await registry.listFor(bob))[0].grants).toEqual([{ roleId: 'editor' }]);
    const state = await snapshot(registry, projectId);
    expect(await changed(registry, projectId, alice.id, { do: 'assign', userId: bob.id, roleId: 'editor' })).toMatchObject({ ok: true, changed: false, state: { revision: state.revision } });
  });

  it('never lets two concurrent owner removals leave a project without a human owner', async () => {
    const { registry, projectId, alice, bob } = await prepared(factory());
    await changed(registry, projectId, alice.id, { do: 'assign', userId: bob.id, roleId: 'owner' });
    const state = await snapshot(registry, projectId);
    const results = await Promise.all([
      registry.changeRoles(projectId, state.revision, { userId: alice.id }, { do: 'remove-member', userId: alice.id }, SITE_PERMISSIONS),
      registry.changeRoles(projectId, state.revision, { userId: bob.id }, { do: 'remove-member', userId: bob.id }, SITE_PERMISSIONS),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toEqual({ ok: false, code: 'CONFLICT' });
    const after = await snapshot(registry, projectId);
    expect(after.members).toHaveLength(1);
    const owner = after.members[0].userId;
    expect(await changed(registry, projectId, owner, { do: 'remove-member', userId: owner })).toEqual({ ok: false, code: 'LAST_OWNER' });
  });

  it('rejects stale definitions when the scope catalogue changed since the form was loaded', async () => {
    const { registry, projectId, alice } = await prepared(factory());
    const before = await snapshot(registry, projectId);
    await registry.createScope(projectId, { title: 'Blog' });
    expect(await registry.changeRoles(projectId, before.revision, { userId: alice.id }, { do: 'assign', userId: alice.id, roleId: 'editor' }, SITE_PERMISSIONS))
      .toEqual({ ok: false, code: 'CONFLICT' });
    const after = await snapshot(registry, projectId);
    await registry.updateScope(projectId, 'common', 1, { title: 'Shared' });
    expect((await snapshot(registry, projectId)).revision).toBe(after.revision + 1);
  });

  it('blocks deletion of a referenced role, then permits deletion after explicit cleanup', async () => {
    const { registry, projectId, alice, bob } = await prepared(factory());
    const role = { projectId, id: 'reviewer', title: 'Reviewer', allowances: [{ permission: 'content.read', scopeId: 'common' }], includes: [] };
    await changed(registry, projectId, alice.id, { do: 'define', role });
    await changed(registry, projectId, alice.id, { do: 'assign', roleId: role.id, userId: bob.id });
    expect(await changed(registry, projectId, alice.id, { do: 'delete', roleId: role.id })).toEqual({ ok: false, code: 'ROLE_IN_USE', uses: [{ kind: 'member', userId: bob.id }] });
    await changed(registry, projectId, alice.id, { do: 'revoke', roleId: role.id, userId: bob.id });
    expect(await changed(registry, projectId, alice.id, { do: 'delete', roleId: role.id })).toMatchObject({ ok: true });
    expect((await registry.roles(projectId)).some((one) => one.id === role.id)).toBe(false);
  });
});

describe('SQL role compare-and-swap', () => {
  it('cannot apply a losing write to the winner even if the injected nonce repeats', async () => {
    const db = d1Like(migrated());
    const { registry, projectId, alice, bob } = await prepared(new SqlRegistry(db, steppingClock()));
    const before = await snapshot(registry, projectId);
    const policy = new ProjectRoleChanges({ ...before, humanIds: [alice.id, bob.id] }, SITE_PERMISSIONS);
    const first = policy.plan({ userId: alice.id }, { do: 'assign', userId: bob.id, roleId: 'editor' });
    const second = policy.plan({ userId: alice.id }, { do: 'assign', userId: bob.id, roleId: 'owner' });
    if (!first.ok || !second.ok) throw new Error('setup failed');
    const store = new SqlProjectRoleStore(db, () => 'same-test-nonce');
    expect(await store.commit(projectId, before.revision, first.state)).toBe(true);
    expect(await store.commit(projectId, before.revision, second.state)).toBe(false);
    expect((await snapshot(registry, projectId)).members).toContainEqual({ userId: bob.id, roleId: 'editor' });
    expect((await snapshot(registry, projectId)).members).not.toContainEqual({ userId: bob.id, roleId: 'owner' });
  });

  it('rolls back the version and every role if a batch fails a database constraint', async () => {
    const db = d1Like(migrated());
    const { registry, projectId } = await prepared(new SqlRegistry(db, steppingClock()));
    const before = await snapshot(registry, projectId);
    const store = new SqlProjectRoleStore(db);
    await expect(store.commit(projectId, before.revision, { ...before, revision: before.revision + 1, members: [...before.members, { userId: 'unknown', roleId: 'editor' }] })).rejects.toThrow(/FOREIGN KEY/);
    expect(await snapshot(registry, projectId)).toEqual(before);
  });
});

describe('scoped role migration', () => {
  function legacy(scope = '') {
    const db = migrated('0016');
    db.prepare('INSERT INTO users (id, via, login, project_limit, created_at) VALUES (?, ?, ?, ?, ?)').run('alice', 'github', 'alice', 1, '2026-11-01');
    db.prepare('INSERT INTO identities (user_id, issuer, subject, login, created_at) VALUES (?, ?, ?, ?, ?)').run('alice', 'github', '1', 'alice', '2026-11-01');
    db.exec('INSERT INTO projects (id, subdomain, namespace, status, mode, storage_bucket, storage_prefix, created_at) VALUES (\'old-project\', \'old-site\', \'old-site\', \'active\', \'shared\', NULL, \'old/\', \'2026-11-01\')');
    db.prepare('INSERT INTO grants (project_id, user_id, role, scope) VALUES (?, ?, ?, ?)').run('old-project', 'alice', 'owner', scope);
    db.exec(fs.readFileSync(path.join(migrations, '0016_project_scopes.sql'), 'utf8'));
    return db;
  }

  it('keeps the confirmed identity and whole assignment while installing explicit Common defaults', async () => {
    const db = legacy();
    db.exec(fs.readFileSync(path.join(migrations, '0017_scoped_roles.sql'), 'utf8'));
    expect(db.prepare('SELECT project_id, user_id, role_id FROM grants').all())
      .toEqual([{ project_id: 'old-project', user_id: 'alice', role_id: 'owner' }]);
    // The current registry also reads invitation usages introduced by later migrations.
    // Verify the conversion first, then finish the schema before opening the current adapter.
    for (const step of REGISTRY_MIGRATIONS.filter((one) => one.name > '0017_scoped_roles')) db.exec(step.sql);
    const state = await snapshot(new SqlRegistry(d1Like(db)), 'old-project');
    expect(state).toMatchObject({ humanIds: ['alice'], members: [{ userId: 'alice', roleId: 'owner' }], scopeIds: ['common'] });
    expect(state.roles).toEqual(new PermissionCatalogue().initialRoles('old-project').sort((a, b) => a.id.localeCompare(b.id)));
  });

  it('refuses an unconfirmed legacy path mapping instead of widening it to a whole-role assignment', () => {
    const db = legacy('pages/blog/*');
    db.exec('BEGIN');
    expect(() => db.exec(fs.readFileSync(path.join(migrations, '0017_scoped_roles.sql'), 'utf8'))).toThrow(/legacy_roles_require_explicit_mapping/);
    db.exec('ROLLBACK');
    expect(db.prepare('SELECT role, scope FROM grants').all()).toEqual([{ role: 'owner', scope: 'pages/blog/*' }]);
  });
});
