import { AccessPolicy, ProjectAllowances } from '../authorization/policy';
import type { IOperationDefinition, IProjectAllowance, TAllowanceHolder } from '../authorization/policy';
import { IdentityError } from '../errors/identityError';

export interface IConsentProject {
  readonly projectId: string;
  readonly scopeIds: readonly string[];
  readonly operations: readonly IOperationDefinition[];
  readonly current: TAllowanceHolder;
  /** A selected role template or explicit request, never the caller's asserted capabilities. */
  readonly selected: TAllowanceHolder;
}

/** Fixed ceilings contain concrete operations and scopes; project operations alone retain *. */
export class GrantCeilings {
  static parse(value: unknown): IProjectAllowance[] | null {
    if (!Array.isArray(value) || value.length > 4096) return null;
    const normalized = ProjectAllowances.of({ may: value });
    if (normalized.length !== value.length || normalized.some((one) => one.permission === '*')) return null;
    return normalized;
  }

  static snapshot(projects: readonly IConsentProject[]): IProjectAllowance[] {
    if (!Array.isArray(projects) || !projects.length || projects.length > 128) throw new IdentityError('INVALID_ISSUANCE');
    const ids = new Set<string>();
    const out: IProjectAllowance[] = [];
    for (const project of projects as readonly IConsentProject[]) {
      if (!project || !ProjectAllowances.isId(project.projectId) || ids.has(project.projectId)) throw new IdentityError('INVALID_ISSUANCE');
      ids.add(project.projectId);
      const policy = new AccessPolicy(project.projectId, project.scopeIds);
      const requested = policy.snapshot(project.selected, project.operations);
      if (!policy.covers(project.current, requested)) throw new IdentityError('INVALID_ISSUANCE');
      out.push(...requested);
    }
    if (!GrantCeilings.parse(out)) throw new IdentityError('INVALID_ISSUANCE');
    return out;
  }

  static current(
    ...args: [
      ceiling: readonly IProjectAllowance[],
      projectId: string,
      scopeIds: readonly string[],
      operations: readonly IOperationDefinition[],
    ]
  ): IProjectAllowance[] {
    const [ceiling, projectId, scopeIds, operations] = args;
    const scopes = new Set(scopeIds);
    const known = new Map(operations.map((operation) => [operation.name, operation.target]));
    return ceiling.filter((one) => one.projectId === projectId
      && known.get(one.permission) === (one.scopeId === '*' ? 'project' : 'resource')
      && (one.scopeId === '*' || scopes.has(one.scopeId))).map((one) => ({ ...one }));
  }
}
