/**
 * @topic Project scopes and permission ceilings
 *
 * A role contains explicit pairs of an operation and a resource scope. Assigning a role assigns
 * the whole set. The host expands roles into project-bound allowances before handing a caller
 * to an action. AccessPolicy checks one actual scope; any() is a separate UI question.
 * A program's effective allowances are intersected with its fixed ceiling, never substituted for it.
 */

export const ALL_SCOPES = '*';
export const COMMON_SCOPE = 'common';
export const OPERATION_RE = /^(?!.*\.\.)(?:@[a-z0-9][a-z0-9-]{0,63}\/)?[a-z0-9][a-z0-9._-]*(?<!\.)(?:\.[a-z][a-z0-9-]*)+$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;

/** one operation in a logical resource scope; * explicitly covers every scope */
export interface IPermissionScope {
  readonly permission: string;
  readonly scopeId: string;
}

/** an allowance is always bound to the project that issued it */
export interface IProjectAllowance extends IPermissionScope {
  readonly projectId: string;
}

/** a stable role identity and its display title; includes refer to stable IDs in this project */
export interface IRoleDefinition {
  readonly projectId: string;
  readonly id: string;
  readonly title: string;
  readonly allowances: readonly IPermissionScope[];
  readonly includes: readonly string[];
}

/** a whole role assigned to a person, without a per-assignment scope */
export interface IRoleAssignment {
  readonly roleId: string;
}

export interface IOperationDefinition {
  readonly name: string;
  readonly target: 'resource' | 'project';
}

export type TAllowanceHolder = { readonly may?: unknown } | null | undefined;

/** Input normalization shared by the policy and the host's wire boundary. */
export class ProjectAllowances {
  static isId(value: unknown): value is string {
    return typeof value === 'string' && ID_RE.test(value);
  }

  static isPermission(value: unknown): value is string {
    return value === '*' || (typeof value === 'string' && OPERATION_RE.test(value));
  }

  static isScope(value: unknown): value is string {
    return value === ALL_SCOPES || ProjectAllowances.isId(value);
  }

  static permissionOf(value: unknown): IPermissionScope | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const raw = value as Record<string, unknown>;
    if (Object.keys(raw).some((key) => key !== 'permission' && key !== 'scopeId')) return null;
    return ProjectAllowances.isPermission(raw.permission) && ProjectAllowances.isScope(raw.scopeId)
      ? { permission: raw.permission, scopeId: raw.scopeId } : null;
  }

  static of(holder: TAllowanceHolder): IProjectAllowance[] {
    if (!Array.isArray(holder?.may)) return [];
    const held: IProjectAllowance[] = [];
    for (const value of holder.may) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const raw = value as Record<string, unknown>;
      if (Object.keys(raw).some((key) => !['projectId', 'permission', 'scopeId'].includes(key))) continue;
      if (!ProjectAllowances.isId(raw.projectId)) continue;
      const permission = ProjectAllowances.permissionOf({ permission: raw.permission, scopeId: raw.scopeId });
      if (permission) held.push({ projectId: raw.projectId, ...permission });
    }
    return ProjectAllowances.unique(held);
  }

  static unique(held: readonly IProjectAllowance[]): IProjectAllowance[] {
    const byKey = new Map<string, IProjectAllowance>();
    for (const allowance of held) {
      byKey.set(JSON.stringify([allowance.projectId, allowance.permission, allowance.scopeId]), { ...allowance });
    }
    return [...byKey.values()];
  }
}

/** Pure authorization for one project's known scopes; no URL or browser selection is consulted. */
export class AccessPolicy {
  private readonly scopes: ReadonlySet<string>;

  constructor(readonly projectId: string, scopeIds: readonly string[]) {
    this.scopes = new Set(scopeIds.filter(ProjectAllowances.isId));
  }

  private knownScope(scopeId: string): boolean {
    return scopeId === ALL_SCOPES || this.scopes.has(scopeId);
  }

  can(holder: TAllowanceHolder, permission: string, scopeId: string): boolean {
    if (!ProjectAllowances.isId(this.projectId) || !OPERATION_RE.test(permission) || !this.knownScope(scopeId)) return false;
    return ProjectAllowances.of(holder).some((held) => held.projectId === this.projectId
      && (held.permission === '*' || held.permission === permission)
      && (held.scopeId === ALL_SCOPES || held.scopeId === scopeId));
  }

  /** UI discovery only: an affirmative answer does not authorize an unnamed resource. */
  any(holder: TAllowanceHolder, permission: string): boolean {
    return this.can(holder, permission, ALL_SCOPES)
      || [...this.scopes].some((scopeId) => this.can(holder, permission, scopeId));
  }

  covers(holder: TAllowanceHolder, needed: readonly IProjectAllowance[]): boolean {
    const own = ProjectAllowances.of(holder);
    return needed.every((one) => one.projectId === this.projectId
      && this.knownScope(one.scopeId) && ProjectAllowances.isPermission(one.permission)
      && own.some((held) => held.projectId === one.projectId
        && (held.permission === '*' || held.permission === one.permission)
        && (held.scopeId === ALL_SCOPES || held.scopeId === one.scopeId)));
  }

  /** Pairwise intersection preserves the narrower operation AND scope, including symbolic *. */
  intersect(holder: TAllowanceHolder, ceiling: readonly IProjectAllowance[]): IProjectAllowance[] {
    const out: IProjectAllowance[] = [];
    const limits = ProjectAllowances.of({ may: ceiling });
    for (const held of ProjectAllowances.of(holder)) {
      for (const limit of limits) {
        if (held.projectId !== this.projectId || limit.projectId !== this.projectId) continue;
        const permission = held.permission === '*' ? limit.permission : held.permission;
        const scopeId = held.scopeId === ALL_SCOPES ? limit.scopeId : held.scopeId;
        if (held.permission !== '*' && limit.permission !== '*' && held.permission !== limit.permission) continue;
        if (held.scopeId !== ALL_SCOPES && limit.scopeId !== ALL_SCOPES && held.scopeId !== limit.scopeId) continue;
        if (this.knownScope(scopeId)) out.push({ projectId: this.projectId, permission, scopeId });
      }
    }
    return ProjectAllowances.unique(out);
  }

  /** Freeze an issuance-time template into known operations and resource scopes. */
  snapshot(holder: TAllowanceHolder, operations: readonly IOperationDefinition[]): IProjectAllowance[] {
    const out: IProjectAllowance[] = [];
    for (const operation of operations) {
      if (!OPERATION_RE.test(operation.name) || !['resource', 'project'].includes(operation.target)) continue;
      const scopes = operation.target === 'project' ? [ALL_SCOPES] : [...this.scopes];
      for (const scopeId of scopes) {
        if (this.can(holder, operation.name, scopeId)) out.push({ projectId: this.projectId, permission: operation.name, scopeId });
      }
    }
    return ProjectAllowances.unique(out);
  }
}

export type TRoleIssue = 'invalid-role' | 'duplicate-role' | 'foreign-project' | 'unknown-scope'
  | 'unknown-operation' | 'wrong-target' | 'unknown-role' | 'role-cycle';

export interface IRoleIssue {
  readonly roleId: string;
  readonly code: TRoleIssue;
  readonly reference?: string;
}

/** Validates a project's complete role graph and expands whole-role assignments. */
export class RolePolicy {
  readonly projectId: string;

  private readonly roles = new Map<string, IRoleDefinition>();

  private readonly problems: IRoleIssue[] = [];

  private readonly invalid = new Set<string>();

  constructor(
    ...args: [
      projectId: string,
      roles: readonly IRoleDefinition[],
      scopeIds: readonly string[],
      operations: readonly IOperationDefinition[],
    ]
  ) {
    const [projectId, roles, scopeIds, operations] = args;
    this.projectId = projectId;
    const scopes = new Set(scopeIds);
    const catalogue = new Map(operations.map((operation) => [operation.name, operation.target]));
    for (const role of roles) {
      this.checkRole(role, scopes, catalogue);
      this.roles.set(role.id, {
        ...role,
        allowances: role.allowances.map((allowance) => ({ ...allowance })),
        includes: [...role.includes],
      });
    }
    const checked = new Set<string>();
    for (const id of this.roles.keys()) this.checkReferences(id, new Set(), checked);
    for (const problem of this.problems) this.invalid.add(problem.roleId);
    // A broken included role invalidates its dependants, without disabling unrelated roles.
    let changed = true;
    while (changed) {
      changed = false;
      for (const role of this.roles.values()) {
        if (this.invalid.has(role.id) || !role.includes.some((id) => this.invalid.has(id))) continue;
        this.invalid.add(role.id);
        changed = true;
      }
    }
  }

  private checkRole(role: IRoleDefinition, scopes: ReadonlySet<string>, operations: ReadonlyMap<string, string>): void {
    if (!ProjectAllowances.isId(role.id) || !role.title.trim()) this.problems.push({ roleId: role.id, code: 'invalid-role' });
    if (role.projectId !== this.projectId) this.problems.push({ roleId: role.id, code: 'foreign-project' });
    if (this.roles.has(role.id)) this.problems.push({ roleId: role.id, code: 'duplicate-role' });
    for (const value of role.allowances) {
      const allowance = ProjectAllowances.permissionOf(value);
      if (!allowance) {
        this.problems.push({ roleId: role.id, code: 'invalid-role' }); continue; 
      }
      if (allowance.scopeId !== ALL_SCOPES && !scopes.has(allowance.scopeId)) {
        this.problems.push({ roleId: role.id, code: 'unknown-scope', reference: allowance.scopeId });
      }
      if (allowance.permission === '*') continue;
      const target = operations.get(allowance.permission);
      if (!target) this.problems.push({ roleId: role.id, code: 'unknown-operation', reference: allowance.permission });
      else if (target === 'project' && allowance.scopeId !== ALL_SCOPES) {
        this.problems.push({ roleId: role.id, code: 'wrong-target', reference: allowance.permission });
      }
    }
  }

  private checkReferences(id: string, visiting: Set<string>, checked: Set<string>): void {
    if (visiting.has(id)) {
      this.problems.push({ roleId: id, code: 'role-cycle' }); return; 
    }
    if (checked.has(id)) return;
    const role = this.roles.get(id);
    if (!role) return;
    visiting.add(id);
    for (const included of role.includes) {
      if (!this.roles.has(included)) this.problems.push({ roleId: id, code: 'unknown-role', reference: included });
      else this.checkReferences(included, visiting, checked);
    }
    visiting.delete(id);
    checked.add(id);
  }

  issues(): readonly IRoleIssue[] {
    return this.problems.map((issue) => ({ ...issue }));
  }

  expand(assignments: readonly IRoleAssignment[]): IProjectAllowance[] {
    const visited = new Set<string>();
    const out: IProjectAllowance[] = [];
    const visit = (id: string): void => {
      if (visited.has(id) || this.invalid.has(id)) return;
      visited.add(id);
      const role = this.roles.get(id);
      if (!role) return;
      for (const allowance of role.allowances) out.push({ projectId: this.projectId, ...allowance });
      for (const included of role.includes) visit(included);
    };
    for (const assignment of assignments) {
      // A legacy/hybrid assignment carrying its own scope never becomes a whole-role grant.
      if (Object.keys(assignment).some((key) => key !== 'roleId')) continue;
      visit(assignment.roleId);
    }
    return ProjectAllowances.unique(out);
  }
}
