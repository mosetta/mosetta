import { AccessPolicy, ProjectAllowances, RolePolicy } from '@mosetta/server-action/access';
import type { IOperationDefinition, IProjectAllowance, IRoleDefinition } from '@mosetta/server-action/access';

/** Only people with a verified identity are assignable; an invitation is not a person. */
export interface IRoleMembership {
  readonly userId: string;
  readonly roleId: string;
}

/** References only: invitation secrets never enter the authorization snapshot. */
export interface IRoleInvitation {
  readonly id: string;
  readonly roleIds: readonly string[];
}

export interface IProjectRoleState {
  readonly projectId: string;
  readonly revision: number;
  readonly scopeIds: readonly string[];
  readonly humanIds: readonly string[];
  readonly roles: readonly IRoleDefinition[];
  readonly members: readonly IRoleMembership[];
  readonly invitations: readonly IRoleInvitation[];
}

/** Supplied by the trusted host, never parsed from a role-management request body. */
export interface IRoleActor {
  readonly userId: string;
  readonly ceiling?: readonly IProjectAllowance[];
}

export type TRoleChange = { readonly do: 'define'; readonly role: IRoleDefinition }
  | { readonly do: 'delete'; readonly roleId: string }
  | { readonly do: 'assign' | 'revoke'; readonly roleId: string; readonly userId: string }
  | { readonly do: 'remove-member'; readonly userId: string };

export type TRoleUse = { readonly kind: 'member'; readonly userId: string }
  | { readonly kind: 'role'; readonly roleId: string }
  | { readonly kind: 'invitation'; readonly invitationId: string };

export type TRoleChangeResult = { readonly ok: true; readonly state: IProjectRoleState; readonly changed: boolean }
  | { readonly ok: false; readonly code: 'NOT_ALLOWED' | 'INVALID_CHANGE' | 'INVALID_ROLE' | 'PROTECTED_ROLE' | 'ROLE_IN_USE'
    | 'NO_ROLE' | 'NO_PERSON' | 'NOT_ASSIGNED' | 'LAST_OWNER' | 'TOO_MANY_ROLES'; readonly uses?: readonly TRoleUse[] };

/** A complete role change, checked against one immutable snapshot before its atomic commit. */
export class ProjectRoleChanges {
  private readonly state: IProjectRoleState;

  private readonly access: AccessPolicy;

  private readonly before: RolePolicy;

  private readonly operations: readonly IOperationDefinition[];

  constructor(state: IProjectRoleState, operations: readonly IOperationDefinition[]) {
    this.operations = operations.map((operation) => ({ ...operation }));
    this.state = ProjectRoleChanges.copy(state);
    this.access = new AccessPolicy(state.projectId, state.scopeIds);
    this.before = this.policy(this.state.roles);
  }

  static copy(state: IProjectRoleState): IProjectRoleState {
    return {
      ...state,
      scopeIds: [...state.scopeIds],
      humanIds: [...state.humanIds],
      roles: state.roles.map((role) => ({ ...role, allowances: role.allowances.map((one) => ({ ...one })), includes: [...role.includes] })),
      members: state.members.map((member) => ({ ...member })),
      invitations: state.invitations.map((invite) => ({ ...invite, roleIds: [...invite.roleIds] })),
    };
  }

  private policy(roles: readonly IRoleDefinition[]): RolePolicy {
    return new RolePolicy(this.state.projectId, roles, this.state.scopeIds, this.operations);
  }

  private held(policy: RolePolicy, userId: string, members = this.state.members): IProjectAllowance[] {
    return policy.expand(members.filter((member) => member.userId === userId).map(({ roleId }) => ({ roleId })));
  }

  private may(actor: IRoleActor): IProjectAllowance[] {
    if (!this.state.humanIds.includes(actor.userId)) return [];
    const may = this.held(this.before, actor.userId);
    return actor.ceiling === undefined ? may : this.access.intersect({ may }, actor.ceiling);
  }

  /** Preserve requirements from invalid old definitions too, so repairing one cannot hide its scope. */
  private requirements(ids: ReadonlySet<string>, roles: readonly IRoleDefinition[]): IProjectAllowance[] {
    const byId = new Map(roles.map((role) => [role.id, role]));
    const visited = new Set<string>();
    const out: IProjectAllowance[] = [];
    const visit = (id: string): void => {
      if (visited.has(id)) return;
      visited.add(id);
      const role = byId.get(id);
      if (!role || role.projectId !== this.state.projectId) return;
      for (const allowance of role.allowances) out.push({ projectId: this.state.projectId, ...allowance });
      for (const included of role.includes) visit(included);
    };
    for (const id of ids) visit(id);
    return ProjectAllowances.unique(out);
  }

  private permitted(may: readonly IProjectAllowance[], operation: string, needed: readonly IProjectAllowance[]): boolean {
    const scopes = needed.length ? [...new Set(needed.map((one) => one.scopeId))] : ['*'];
    return this.access.covers({ may }, needed) && scopes.every((scope) => this.access.can({ may }, operation, scope));
  }

  private hasOwner(state: IProjectRoleState, policy: RolePolicy): boolean {
    return state.humanIds.some((userId) => this.held(policy, userId, state.members)
      .some((allowance) => allowance.permission === '*' && allowance.scopeId === '*'));
  }

  private finish(roles: readonly IRoleDefinition[], members: readonly IRoleMembership[]): TRoleChangeResult {
    const state = { ...this.state, roles, members };
    if (!this.hasOwner(state, this.policy(roles))) return { ok: false, code: 'LAST_OWNER' };
    const changed = JSON.stringify(roles) !== JSON.stringify(this.state.roles) || JSON.stringify(members) !== JSON.stringify(this.state.members);
    return { ok: true, state: ProjectRoleChanges.copy({ ...state, revision: state.revision + (changed ? 1 : 0) }), changed };
  }

  private static validRole(role: IRoleDefinition): boolean {
    if (!role || typeof role !== 'object' || Array.isArray(role)) return false;
    if (Object.keys(role).some((key) => !['projectId', 'id', 'title', 'allowances', 'includes'].includes(key))) return false;
    return ProjectAllowances.isId(role.projectId) && ProjectAllowances.isId(role.id)
      && typeof role.title === 'string' && !!role.title.trim() && role.title.trim().length <= 80
      && Array.isArray(role.allowances) && role.allowances.length <= 200
      && role.allowances.every((one) => ProjectAllowances.permissionOf(one) !== null)
      && Array.isArray(role.includes) && role.includes.length <= 50 && role.includes.every(ProjectAllowances.isId);
  }

  private define(role: IRoleDefinition, may: readonly IProjectAllowance[]): TRoleChangeResult {
    if (!ProjectRoleChanges.validRole(role) || role.projectId !== this.state.projectId) return { ok: false, code: 'INVALID_ROLE' };
    if (role.id === 'owner') return { ok: false, code: 'PROTECTED_ROLE' };
    const exists = this.state.roles.some((one) => one.id === role.id);
    if (!exists && this.state.roles.length >= 50) return { ok: false, code: 'TOO_MANY_ROLES' };
    const normalized = { ...role, title: role.title.trim().normalize('NFC'), includes: [...new Set(role.includes)] };
    const roles = exists ? this.state.roles.map((one) => one.id === role.id ? normalized : one) : [...this.state.roles, normalized];
    const included = this.includedIds(role.id, roles);
    const after = this.policy(roles);
    if (after.issues().some((issue) => included.has(issue.roleId))) return { ok: false, code: 'INVALID_ROLE' };
    const touched = new Set([role.id]);
    const needed = ProjectAllowances.unique([...this.requirements(touched, this.state.roles), ...this.requirements(touched, roles)]);
    if (!this.permitted(may, 'roles.manage', needed)) return { ok: false, code: 'NOT_ALLOWED' };
    const changesHolder = this.state.humanIds.some((id) => {
      const beforeMay = this.held(this.before, id);
      const afterMay = this.held(after, id);
      return !this.access.covers({ may: beforeMay }, afterMay) || !this.access.covers({ may: afterMay }, beforeMay);
    });
    if (changesHolder && !this.permitted(may, 'roles.assign', needed)) return { ok: false, code: 'NOT_ALLOWED' };
    return this.finish(roles, this.state.members);
  }

  private uses(roleId: string): TRoleUse[] {
    return [
      ...this.state.members.filter((member) => member.roleId === roleId).map(({ userId }): TRoleUse => ({ kind: 'member', userId })),
      ...this.state.roles.filter((role) => role.includes.includes(roleId)).map(({ id }): TRoleUse => ({ kind: 'role', roleId: id })),
      ...this.state.invitations.filter((invite) => invite.roleIds.includes(roleId)).map(({ id }): TRoleUse => ({ kind: 'invitation', invitationId: id })),
    ];
  }

  private removeRole(roleId: string, may: readonly IProjectAllowance[]): TRoleChangeResult {
    if (!this.state.roles.some((role) => role.id === roleId)) return { ok: false, code: 'NO_ROLE' };
    if (roleId === 'owner') return { ok: false, code: 'PROTECTED_ROLE' };
    if (!this.permitted(may, 'roles.manage', this.requirements(new Set([roleId]), this.state.roles))) return { ok: false, code: 'NOT_ALLOWED' };
    const uses = this.uses(roleId);
    if (uses.length) return { ok: false, code: 'ROLE_IN_USE', uses };
    return this.finish(this.state.roles.filter((role) => role.id !== roleId), this.state.members);
  }

  /** The same wildcard-preserving whole-role test is used for membership and durable invitations. */
  canAssign(actor: IRoleActor, roleIds: readonly string[]): boolean {
    const ids = new Set(roleIds);
    if (!ids.size || ids.size !== roleIds.length || [...ids].some((id) => !this.state.roles.some((role) => role.id === id))) return false;
    const included = new Set([...ids].flatMap((id) => [...this.includedIds(id, this.state.roles)]));
    return !this.before.issues().some((issue) => included.has(issue.roleId))
      && this.permitted(this.may(actor), 'roles.assign', this.requirements(ids, this.state.roles));
  }

  private membership(change: Exclude<TRoleChange, { do: 'define' | 'delete' }>, may: readonly IProjectAllowance[]): TRoleChangeResult {
    const held = this.state.members.filter((member) => member.userId === change.userId);
    const ids = new Set(change.do === 'remove-member' ? held.map((member) => member.roleId) : [change.roleId]);
    if (!ids.size) return { ok: false, code: 'NOT_ASSIGNED' };
    if ([...ids].some((id) => !this.state.roles.some((role) => role.id === id))) return { ok: false, code: 'NO_ROLE' };
    if (!this.permitted(may, 'roles.assign', this.requirements(ids, this.state.roles))) return { ok: false, code: 'NOT_ALLOWED' };
    if (change.do === 'assign') {
      if (!this.state.humanIds.includes(change.userId)) return { ok: false, code: 'NO_PERSON' };
      if (this.before.issues().some((issue) => this.includedIds(change.roleId, this.state.roles).has(issue.roleId))) return { ok: false, code: 'INVALID_ROLE' };
      if (held.some((member) => member.roleId === change.roleId)) return this.finish(this.state.roles, this.state.members);
      return this.finish(this.state.roles, [...this.state.members, { userId: change.userId, roleId: change.roleId }]);
    }
    if (change.do === 'revoke' && !held.some((member) => member.roleId === change.roleId)) return { ok: false, code: 'NOT_ASSIGNED' };
    return this.finish(this.state.roles, this.state.members.filter((member) => member.userId !== change.userId || (change.do === 'revoke' && member.roleId !== change.roleId)));
  }

  private includedIds(roleId: string, roles: readonly IRoleDefinition[]): Set<string> {
    const byId = new Map(roles.map((role) => [role.id, role]));
    const visited = new Set<string>();
    const visit = (id: string): void => {
      if (visited.has(id)) return;
      visited.add(id);
      for (const included of byId.get(id)?.includes ?? []) visit(included);
    };
    visit(roleId);
    return visited;
  }

  static validChange(change: TRoleChange): boolean {
    if (!change || typeof change !== 'object' || Array.isArray(change)) return false;
    const keys: Record<string, string[]> = {
      define: ['do', 'role'], delete: ['do', 'roleId'],
      assign: ['do', 'roleId', 'userId'], revoke: ['do', 'roleId', 'userId'],
      'remove-member': ['do', 'userId'],
    };
    if (typeof change.do !== 'string' || !Object.hasOwn(keys, change.do)) return false;
    const allowed = keys[change.do];
    if (!allowed || allowed.some((key) => !(key in change)) || Object.keys(change).some((key) => !allowed.includes(key))) return false;
    if ('roleId' in change && !ProjectAllowances.isId(change.roleId)) return false;
    return !('userId' in change) || ProjectAllowances.isId(change.userId);
  }

  plan(actor: IRoleActor, change: TRoleChange): TRoleChangeResult {
    if (!ProjectRoleChanges.validChange(change)) return { ok: false, code: 'INVALID_CHANGE' };
    const may = this.may(actor);
    if (!may.length) return { ok: false, code: 'NOT_ALLOWED' };
    if (change.do === 'define') return this.define(change.role, may);
    if (change.do === 'delete') return this.removeRole(change.roleId, may);
    return this.membership(change, may);
  }
}
