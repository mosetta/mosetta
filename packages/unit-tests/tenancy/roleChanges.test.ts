import { describe, expect, it } from 'vitest';
import type { IPermissionScope, IRoleDefinition } from '../../identity/src/authorization/policy';
import { SITE_PERMISSIONS } from '../../content/src/permissionCatalogue';
import { ProjectRoleChanges } from '../../tenancy/src/roleChanges';
import type { IProjectRoleState, TRoleChange, TRoleChangeResult } from '../../tenancy/src/roleChanges';

function role(id: string, allowances: readonly IPermissionScope[] = [], includes: readonly string[] = []): IRoleDefinition {
  return { projectId: 'project-a', id, title: id, allowances, includes };
}

function inScope(scopeId: string, ...permissions: string[]): IPermissionScope[] {
  return permissions.map((permission) => ({ permission, scopeId }));
}

function state(extra: Partial<IProjectRoleState> = {}): IProjectRoleState {
  return {
    projectId: 'project-a', revision: 7, scopeIds: ['common', 'blog'], humanIds: ['alice', 'bob', 'manager'],
    roles: [role('owner', inScope('*', '*')), role('reader', inScope('blog', 'content.read'))],
    members: [{ userId: 'alice', roleId: 'owner' }], invitations: [], ...extra,
  };
}

function asManager(permissions: readonly IPermissionScope[], members: IProjectRoleState['members'] = []): IProjectRoleState {
  const start = state();
  return { ...start, roles: [...start.roles, role('manager-role', permissions)], members: [...start.members, ...members, { userId: 'manager', roleId: 'manager-role' }] };
}

function plan(start: IProjectRoleState, change: TRoleChange, userId = 'alice'): TRoleChangeResult {
  return new ProjectRoleChanges(start, SITE_PERMISSIONS).plan({ userId }, change);
}

describe('atomic project role decisions', () => {
  it('assigns a whole role only with assign and its capabilities in every scope', () => {
    const start = asManager(inScope('blog', 'roles.assign', 'content.read'));
    const change = { do: 'assign' as const, roleId: 'reader', userId: 'bob' };
    expect(plan(start, change, 'manager')).toMatchObject({ ok: true, changed: true, state: { revision: 8, members: expect.arrayContaining([{ userId: 'bob', roleId: 'reader' }]) } });
    const common = role('both', [...inScope('blog', 'content.read'), ...inScope('common', 'content.read')]);
    expect(plan({ ...start, roles: [...start.roles, common] }, { ...change, roleId: 'both' }, 'manager')).toEqual({ ok: false, code: 'NOT_ALLOWED' });
    expect(plan(asManager(inScope('blog', 'roles.assign')), change, 'manager')).toEqual({ ok: false, code: 'NOT_ALLOWED' });
  });

  it('keeps an Owner program inside the ceiling supplied by its trusted host', () => {
    const policy = new ProjectRoleChanges(state(), SITE_PERMISSIONS);
    expect(policy.plan({ userId: 'alice', ceiling: [{ projectId: 'project-a', permission: 'roles.assign', scopeId: 'blog' }] }, { do: 'assign', roleId: 'reader', userId: 'bob' }))
      .toEqual({ ok: false, code: 'NOT_ALLOWED' });
    expect(policy.plan({ userId: 'alice', ceiling: [] }, { do: 'delete', roleId: 'reader' })).toEqual({ ok: false, code: 'NOT_ALLOWED' });
  });

  it('does not accept a per-assignment scope, an unknown command or a foreign project definition', () => {
    expect(plan(state(), { do: 'assign', roleId: 'owner', userId: 'bob', where: 'pages/blog/*' } as TRoleChange)).toEqual({ ok: false, code: 'INVALID_CHANGE' });
    for (const invalid of ['unrole', '__proto__', 'constructor', 'toString']) {
      expect(plan(state(), { do: invalid } as unknown as TRoleChange)).toEqual({ ok: false, code: 'INVALID_CHANGE' });
    }
    expect(plan(state(), { do: 'define', role: { ...role('foreign'), projectId: 'project-b' } })).toEqual({ ok: false, code: 'INVALID_ROLE' });
  });

  it('requires management and coverage of the definition both before and after a scope change', () => {
    const start = asManager(inScope('common', 'roles.manage', 'content.read'));
    expect(plan(start, { do: 'define', role: role('reader', inScope('common', 'content.read')) }, 'manager')).toEqual({ ok: false, code: 'NOT_ALLOWED' });
    expect(plan(state(), { do: 'define', role: role('reader', inScope('common', 'content.read')) })).toMatchObject({ ok: true });
  });

  it('allows defining an unassigned role with manage, then requires assign to change a holder', () => {
    const permissions = inScope('blog', 'roles.manage', 'content.read', 'content.edit');
    const changed = role('reader', inScope('blog', 'content.read', 'content.edit'));
    expect(plan(asManager(permissions), { do: 'define', role: changed }, 'manager')).toMatchObject({ ok: true });
    const held = asManager(permissions, [{ userId: 'bob', roleId: 'reader' }]);
    expect(plan(held, { do: 'define', role: changed }, 'manager')).toEqual({ ok: false, code: 'NOT_ALLOWED' });
  });

  it('checks indirect holders without requiring management of an unchanged unrelated scope', () => {
    const base = asManager(inScope('blog', 'roles.manage', 'content.read', 'content.edit'), [{ userId: 'bob', roleId: 'mixed' }]);
    const start = { ...base, roles: [...base.roles, role('mixed', inScope('common', 'content.read'), ['reader'])] };
    const change = { do: 'define' as const, role: role('reader', inScope('blog', 'content.read', 'content.edit')) };
    expect(plan(start, change, 'manager')).toEqual({ ok: false, code: 'NOT_ALLOWED' });
    const manager = role('manager-role', inScope('blog', 'roles.manage', 'roles.assign', 'content.read', 'content.edit'));
    expect(plan({ ...start, roles: start.roles.map((one) => one.id === manager.id ? manager : one) }, change, 'manager')).toMatchObject({ ok: true });
  });

  it('does not require assign to rename an assigned role without changing its capabilities', () => {
    const start = asManager(inScope('blog', 'roles.manage', 'content.read'), [{ userId: 'bob', roleId: 'reader' }]);
    expect(plan(start, { do: 'define', role: { ...role('reader', inScope('blog', 'content.read')), title: 'Reviewer' } }, 'manager')).toMatchObject({ ok: true });
  });

  it('rejects cycles, unknown roles, scopes, operations and project operations in a local scope', () => {
    const invalid = [
      role('reader', [], ['reader']), role('reader', [], ['absent']),
      role('reader', inScope('absent', 'content.read')), role('reader', inScope('blog', 'unknown.op')),
      role('reader', inScope('blog', 'code.edit')), role('reader', inScope('blog', 'content.*')),
    ];
    for (const next of invalid) expect(plan(state(), { do: 'define', role: next })).toEqual({ ok: false, code: 'INVALID_ROLE' });
    const start = state({ roles: [...state().roles, role('outer', [], ['reader'])] });
    expect(plan(start, { do: 'define', role: role('reader', [], ['outer']) })).toEqual({ ok: false, code: 'INVALID_ROLE' });
  });

  it('rejects an included broken role while an unrelated broken role does not disable Owner', () => {
    const start = state({ roles: [...state().roles, role('broken', inScope('blog', 'removed.operation'))] });
    expect(plan(start, { do: 'define', role: role('valid', inScope('blog', 'content.read')) })).toMatchObject({ ok: true });
    expect(plan(start, { do: 'define', role: role('invalid', [], ['broken']) })).toEqual({ ok: false, code: 'INVALID_ROLE' });
    expect(plan(start, { do: 'assign', roleId: 'broken', userId: 'bob' })).toEqual({ ok: false, code: 'INVALID_ROLE' });
    expect(plan(start, { do: 'define', role: role('broken', inScope('blog', 'content.read')) })).toMatchObject({ ok: true });
  });

  it('protects the system Owner definition and the final human with universal capabilities', () => {
    expect(plan(state(), { do: 'define', role: role('owner', []) })).toEqual({ ok: false, code: 'PROTECTED_ROLE' });
    expect(plan(state(), { do: 'delete', roleId: 'owner' })).toEqual({ ok: false, code: 'PROTECTED_ROLE' });
    expect(plan(state(), { do: 'revoke', roleId: 'owner', userId: 'alice' })).toEqual({ ok: false, code: 'LAST_OWNER' });
    expect(plan(state(), { do: 'remove-member', userId: 'alice' })).toEqual({ ok: false, code: 'LAST_OWNER' });
  });

  it('recognizes a universal owner through includes without checking a holder role name', () => {
    const start = state({ roles: [...state().roles, role('steward', [], ['owner'])], members: [...state().members, { userId: 'bob', roleId: 'steward' }] });
    expect(plan(start, { do: 'revoke', roleId: 'owner', userId: 'alice' })).toMatchObject({ ok: true });
    const last = { ...start, members: [{ userId: 'bob', roleId: 'steward' }] };
    expect(plan(last, { do: 'define', role: role('steward', inScope('*', 'content.read')) }, 'bob')).toEqual({ ok: false, code: 'LAST_OWNER' });
  });

  it('does not count pending invitations, unsigned identities or a finite permission list as an owner', () => {
    const start = state({
      humanIds: ['alice'], invitations: [{ id: 'invite', roleIds: ['owner'] }],
      roles: [...state().roles, role('all-current', SITE_PERMISSIONS.map((one) => ({ permission: one.name, scopeId: '*' })))],
      members: [...state().members, { userId: 'unsigned', roleId: 'owner' }, { userId: 'universal-looking', roleId: 'all-current' }],
    });
    expect(plan(start, { do: 'revoke', roleId: 'owner', userId: 'alice' })).toEqual({ ok: false, code: 'LAST_OWNER' });
    expect(plan(start, { do: 'assign', roleId: 'reader', userId: 'unsigned' })).toEqual({ ok: false, code: 'NO_PERSON' });
  });

  it('protects the last owner against changing a custom universal definition', () => {
    const start = state({ roles: [...state().roles, role('custom', inScope('*', '*'))], members: [{ userId: 'alice', roleId: 'custom' }] });
    expect(plan(start, { do: 'define', role: role('custom', inScope('*', 'content.read')) })).toEqual({ ok: false, code: 'LAST_OWNER' });
  });

  it('reports every kind of role use and never removes assignments as a side effect of deletion', () => {
    const start = state({ roles: [...state().roles, role('outer', [], ['reader'])], members: [...state().members, { userId: 'bob', roleId: 'reader' }], invitations: [{ id: 'invite', roleIds: ['reader'] }] });
    expect(plan(start, { do: 'delete', roleId: 'reader' })).toEqual({ ok: false, code: 'ROLE_IN_USE', uses: [
      { kind: 'member', userId: 'bob' }, { kind: 'role', roleId: 'outer' }, { kind: 'invitation', invitationId: 'invite' },
    ] });
    expect(start.members).toHaveLength(2);
    expect(plan(state(), { do: 'delete', roleId: 'reader' })).toMatchObject({ ok: true, state: { roles: [expect.objectContaining({ id: 'owner' })] } });
  });

  it('assigns idempotently and rejects an empty role without global assignment authority', () => {
    const start = state({ members: [...state().members, { userId: 'bob', roleId: 'reader' }] });
    expect(plan(start, { do: 'assign', userId: 'bob', roleId: 'reader' })).toMatchObject({ ok: true, changed: false, state: { revision: 7 } });
    const local = asManager(inScope('blog', 'roles.assign'));
    expect(plan({ ...local, roles: [...local.roles, role('empty')] }, { do: 'assign', userId: 'bob', roleId: 'empty' }, 'manager')).toEqual({ ok: false, code: 'NOT_ALLOWED' });
  });

  it('checks all held roles before removing a member', () => {
    const start = asManager(inScope('blog', 'roles.assign', 'content.read'), [{ userId: 'bob', roleId: 'reader' }, { userId: 'bob', roleId: 'owner' }]);
    expect(plan(start, { do: 'remove-member', userId: 'bob' }, 'manager')).toEqual({ ok: false, code: 'NOT_ALLOWED' });
    expect(plan(start, { do: 'remove-member', userId: 'bob' })).toMatchObject({ ok: true });
    expect(plan(start, { do: 'revoke', userId: 'manager', roleId: 'reader' })).toEqual({ ok: false, code: 'NOT_ASSIGNED' });
  });

  it('keeps the checked snapshot and returned next state independent of caller mutation', () => {
    const start = state();
    const policy = new ProjectRoleChanges(start, SITE_PERMISSIONS);
    (start.members as { userId: string; roleId: string }[]).splice(0);
    const first = policy.plan({ userId: 'alice' }, { do: 'assign', userId: 'bob', roleId: 'reader' });
    if (!first.ok) throw new Error(first.code);
    (first.state.roles as IRoleDefinition[]).splice(0);
    expect(policy.plan({ userId: 'alice' }, { do: 'assign', userId: 'bob', roleId: 'reader' })).toMatchObject({ ok: true });
  });
});
