import { ProjectAllowances } from '@mosetta/server-action/access';
import type { IRoleAssignment, IRoleDefinition } from '@mosetta/server-action/access';

export interface IHeldRole extends IRoleAssignment {}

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

export interface IScopeShown {
  readonly id: string;
  readonly title: string;
}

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

export interface IRoleSummaryOptions {
  readonly role: ISiteRole;
  readonly scopes: readonly IScopeShown[];
  readonly roles: readonly ISiteRole[];
  readonly permissions: readonly IPermissionShown[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isIdList = (value: unknown): value is string[] => Array.isArray(value) && value.every(ProjectAllowances.isId);

/** Validates host people/roles payloads and formats role labels and summaries. */
export class SitePeopleModel {
  static parse(value: unknown): ISitePeople | null {
    if (!isRecord(value) || !ProjectAllowances.isId(value.projectId) || !Number.isSafeInteger(value.revision)) return null;
    const people = SitePeopleModel.parseList(value.people, SitePeopleModel.parsePerson);
    const roles = SitePeopleModel.parseList(value.roles, (raw) => SitePeopleModel.parseRole(raw, value.projectId as string));
    const scopes = SitePeopleModel.parseList(value.scopes, SitePeopleModel.parseScope);
    const permissions = SitePeopleModel.parseList(value.permissions, SitePeopleModel.parsePermission);
    if (!people || !roles || !scopes || !permissions) return null;
    return {
      projectId: value.projectId,
      revision: value.revision as number,
      people,
      roles,
      scopes,
      permissions,
      manage: value.manage === true,
      assign: value.assign === true,
    };
  }

  static heldRoleLabel(held: IHeldRole, roles: readonly ISiteRole[]): string {
    return roles.find((role) => role.id === held.roleId)?.title ?? held.roleId;
  }

  static resolveOperation(permission: string, permissions: readonly IPermissionShown[]): IPermissionShown | undefined {
    const exact = permissions.find((one) => one.name === permission);
    if (exact) return exact;
    if (permission.startsWith('@') || permission.includes('/')) return undefined;
    const mosettaScoped = permissions.find((one) => one.name === `@mosetta/${permission}`);
    if (mosettaScoped) return mosettaScoped;
    const suffixMatches = permissions.filter((one) => one.name.startsWith('@') && one.name.endsWith(`/${permission}`));
    return suffixMatches.length === 1 ? suffixMatches[0] : undefined;
  }

  static normalizeAllowances(
    allowances: readonly { readonly permission: string; readonly scopeId: string }[],
    permissions: readonly IPermissionShown[],
  ): { readonly permission: string; readonly scopeId: string }[] {
    const seen = new Set<string>();
    const out: { readonly permission: string; readonly scopeId: string }[] = [];
    for (const one of allowances) {
      const resolved = one.permission === '*' ? undefined : SitePeopleModel.resolveOperation(one.permission, permissions);
      const permission = resolved?.name ?? one.permission;
      const scopeId = resolved?.target === 'project' ? '*' : one.scopeId;
      const key = `${permission}\0${scopeId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ permission, scopeId });
    }
    return out;
  }

  static roleSummary(options: IRoleSummaryOptions): string {
    const { role, scopes, roles, permissions } = options;
    if (role.protected) return 'Full access to the project and all of its scopes.';
    const included = role.includes.map((id) => `Includes ${roles.find((one) => one.id === id)?.title ?? id}`);
    const own = role.allowances.map(({ permission, scopeId }) => {
      const operation = SitePeopleModel.resolveOperation(permission, permissions);
      const scope = operation?.target === 'project'
        ? 'entire project'
        : scopeId === '*' ? 'all scopes' : scopes.find((one) => one.id === scopeId)?.title ?? scopeId;
      return `${permission === '*' ? 'Everything' : operation?.title ?? permission} · ${scope}`;
    });
    return [...included, ...own].join(', ') || 'No capabilities';
  }

  private static parseList<T>(input: unknown, parseItem: (raw: unknown) => T | null): T[] | null {
    if (!Array.isArray(input)) return null;
    const out: T[] = [];
    for (const raw of input) {
      const item = parseItem(raw);
      if (!item) return null;
      out.push(item);
    }
    return out;
  }

  private static parsePerson(raw: unknown): ISitePerson | null {
    if (!isRecord(raw) || !ProjectAllowances.isId(raw.id) || typeof raw.login !== 'string' || typeof raw.via !== 'string') return null;
    const grants = SitePeopleModel.parseList(raw.grants, (grant) => (
      isRecord(grant) && Object.keys(grant).every((key) => key === 'roleId') && ProjectAllowances.isId(grant.roleId)
        ? { roleId: grant.roleId }
        : null
    ));
    return grants ? { id: raw.id, via: raw.via, login: raw.login, grants } : null;
  }

  private static parseRole(raw: unknown, projectId: string): ISiteRole | null {
    if (!isRecord(raw) || raw.projectId !== projectId || !ProjectAllowances.isId(raw.id) || typeof raw.title !== 'string') return null;
    if (!Array.isArray(raw.allowances) || !isIdList(raw.includes)) return null;
    const allowances = raw.allowances.map(ProjectAllowances.permissionOf);
    if (allowances.some((one) => one === null)) return null;
    return {
      projectId,
      id: raw.id,
      title: raw.title,
      allowances: allowances.filter((one) => one !== null),
      includes: [...raw.includes],
      protected: raw.protected === true,
    };
  }

  private static parseScope(raw: unknown): IScopeShown | null {
    if (!isRecord(raw) || !ProjectAllowances.isId(raw.id) || typeof raw.title !== 'string') return null;
    return { id: raw.id, title: raw.title };
  }

  private static parsePermission(raw: unknown): IPermissionShown | null {
    if (!isRecord(raw) || typeof raw.name !== 'string' || typeof raw.title !== 'string' || typeof raw.about !== 'string') return null;
    if (raw.target !== 'resource' && raw.target !== 'project') return null;
    return { name: raw.name, title: raw.title, about: raw.about, target: raw.target };
  }
}
