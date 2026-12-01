/**
 * @doc Permission-based authorization
 *
 * Authorization evaluates explicit permissions rather than role names. Roles are expanded by the
 * host into project-bound allowances (`IProjectAllowance`: `{ projectId, permission, scopeId }`),
 * and server actions check access with `AccessPolicy` (`can(caller, permission, scopeId)` /
 * `require(...)`), keeping business logic decoupled from role definitions.
 *
 * Delegation and program keys enforce strict permission ceilings: a program key's effective
 * allowances are always the intersection of the delegating human's permissions and the key's fixed
 * ceiling, never a union or escalation.
 *
 * Identity enters through a standard OIDC seam and travels across platform boundaries as
 * asymmetrically signed passes, so downstream isolates verify caller claims without calling back
 * to the identity provider on every request.
 */
export { AccessPolicy, RolePolicy, ProjectAllowances, ALL_SCOPES, COMMON_SCOPE, OPERATION_RE } from './authorization/policy';
export type { IPermissionScope, IProjectAllowance, IRoleDefinition, IRoleAssignment, IOperationDefinition, IRoleIssue, TRoleIssue, TAllowanceHolder } from './authorization/policy';
