/**
 * @topic Project-bound authorization
 *
 * A role contains explicit operation/scope pairs. The host expands whole-role assignments into
 * project-bound allowances; code checks the actual resource scope with AccessPolicy.can().
 * AccessPolicy.any() is a separate UI discovery question, never an authorization for a mutation.
 * ProjectAccess reads the target context set by the trusted host, independently of the caller.
 */
import { AccessPolicy, ProjectAllowances } from '@mosetta/identity/authorization';

export { AccessPolicy, RolePolicy, ProjectAllowances, ALL_SCOPES, COMMON_SCOPE, OPERATION_RE } from '@mosetta/identity/authorization';
export type { IPermissionScope, IProjectAllowance, IRoleDefinition, IRoleAssignment, IOperationDefinition, IRoleIssue, TRoleIssue, TAllowanceHolder } from '@mosetta/identity/authorization';

export const PROJECT_ACCESS_HEADER = 'x-mosetta-project-access';

export interface IProjectAccessContext {
  readonly projectId: string;
  readonly scopeIds: readonly string[];
}

/** The target is the host's project, never a project inferred from a caller's allowances. */
export class ProjectAccess {
  static context(value: unknown): IProjectAccessContext | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const raw = value as Record<string, unknown>;
    if (Object.keys(raw).some((key) => !['projectId', 'scopeIds'].includes(key))) return null;
    return ProjectAllowances.isId(raw.projectId) && Array.isArray(raw.scopeIds) && raw.scopeIds.every(ProjectAllowances.isId)
      ? { projectId: raw.projectId, scopeIds: [...new Set(raw.scopeIds)] } : null;
  }

  static read(request: Request): IProjectAccessContext | null {
    const value = request.headers.get(PROJECT_ACCESS_HEADER);
    if (!value) return null;
    try {
      return ProjectAccess.context(JSON.parse(value));
    } catch {
      // fallback: malformed project-access header is treated as absent
      return null;
    }
  }

  static of(request: Request): AccessPolicy | null {
    const context = ProjectAccess.read(request);
    return context ? new AccessPolicy(context.projectId, context.scopeIds) : null;
  }

  static withContext(request: Request, context: IProjectAccessContext): Request {
    const headers = new Headers(request.headers);
    headers.delete(PROJECT_ACCESS_HEADER);
    const valid = ProjectAccess.context(context);
    if (valid) headers.set(PROJECT_ACCESS_HEADER, JSON.stringify(valid));
    return new Request(request, { headers });
  }
}
