import { ProjectAllowances } from '@mosetta/server-action/access';
import type { IRoleAssignment, IRoleDefinition } from '@mosetta/server-action/access';

export type IHeldRole = IRoleAssignment;
export interface ISitePerson {
  readonly id: string;
  readonly via: string;
  readonly login: string;
  readonly grants: readonly IHeldRole[];
}
export interface ISiteRole extends IRoleDefinition {
  readonly protected: boolean;
}
export interface IPermissionShown {
  readonly name: string;
  readonly title: string;
  readonly about: string;
  readonly target: 'resource' | 'project';
}
export interface IScopeShown { readonly id: string; readonly title: string }
export interface ISitePeople {
  readonly projectId: string;
  readonly revision: number;
  readonly people: readonly ISitePerson[];
  readonly roles: readonly ISiteRole[];
  readonly scopes: readonly IScopeShown[];
  readonly permissions: readonly IPermissionShown[];
  readonly manage: boolean;
  readonly assign: boolean;
}
export type TPeopleChange = { readonly do: 'define'; readonly role: IRoleDefinition }
  | { readonly do: 'assign' | 'revoke'; readonly userId: string; readonly roleId: string }
  | { readonly do: 'remove-member'; readonly userId: string }
  | { readonly do: 'delete'; readonly roleId: string };

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const names = (value: unknown): value is string[] => Array.isArray(value) && value.every(ProjectAllowances.isId);

export function sitePeopleOf(value: unknown): ISitePeople | null {
  if (!object(value) || !ProjectAllowances.isId(value.projectId) || !Number.isSafeInteger(value.revision)
    || !Array.isArray(value.people) || !Array.isArray(value.roles) || !Array.isArray(value.scopes) || !Array.isArray(value.permissions)) return null;
  const projectId = value.projectId;
  const people: ISitePerson[] = [];
  for (const raw of value.people) {
    if (!object(raw) || !ProjectAllowances.isId(raw.id) || typeof raw.login !== 'string' || typeof raw.via !== 'string' || !Array.isArray(raw.grants)) return null;
    const grants: IHeldRole[] = [];
    for (const grant of raw.grants) {
      if (!object(grant) || Object.keys(grant).some((key) => key !== 'roleId') || !ProjectAllowances.isId(grant.roleId)) return null;
      grants.push({ roleId: grant.roleId });
    }
    people.push({ id: raw.id, via: raw.via, login: raw.login, grants });
  }
  const roles: ISiteRole[] = [];
  for (const raw of value.roles) {
    if (!object(raw) || raw.projectId !== projectId || !ProjectAllowances.isId(raw.id) || typeof raw.title !== 'string' || !Array.isArray(raw.allowances) || !names(raw.includes)) return null;
    const allowances = raw.allowances.map(ProjectAllowances.permissionOf);
    if (allowances.some((one) => one === null)) return null;
    roles.push({ projectId, id: raw.id, title: raw.title, allowances: allowances.filter((one) => one !== null), includes: [...raw.includes], protected: raw.protected === true });
  }
  const scopes: IScopeShown[] = [];
  for (const raw of value.scopes) {
    if (!object(raw) || !ProjectAllowances.isId(raw.id) || typeof raw.title !== 'string') return null;
    scopes.push({ id: raw.id, title: raw.title });
  }
  const permissions: IPermissionShown[] = [];
  for (const raw of value.permissions) {
    if (!object(raw) || typeof raw.name !== 'string' || typeof raw.title !== 'string' || typeof raw.about !== 'string' || !['resource', 'project'].includes(raw.target as string)) return null;
    permissions.push({ name: raw.name, title: raw.title, about: raw.about, target: raw.target as 'resource' | 'project' });
  }
  return { projectId, revision: value.revision as number, people, roles, scopes, permissions, manage: value.manage === true, assign: value.assign === true };
}

export function heldRoleLabel(held: IHeldRole, roles: readonly ISiteRole[]): string {
  return roles.find((role) => role.id === held.roleId)?.title ?? held.roleId;
}

export function roleSummary(role: ISiteRole, scopes: readonly IScopeShown[], roles: readonly ISiteRole[], permissions: readonly IPermissionShown[]): string {
  if (role.protected) return 'Full access to the project and all of its scopes.';
  const included = role.includes.map((id) => `Includes ${roles.find((one) => one.id === id)?.title ?? id}`);
  const own = role.allowances.map(({ permission, scopeId }) => {
    const operation = permissions.find((one) => one.name === permission);
    const scope = operation?.target === 'project' ? 'entire project'
      : scopeId === '*' ? 'all scopes' : scopes.find((one) => one.id === scopeId)?.title ?? scopeId;
    return `${permission === '*' ? 'Everything' : operation?.title ?? permission} · ${scope}`;
  });
  return [...included, ...own].join(', ') || 'No capabilities';
}
