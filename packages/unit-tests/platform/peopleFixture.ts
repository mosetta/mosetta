// Test fixture: expand stored whole-role assignments from a project's authorization snapshot.
import { RolePolicy } from '../../server-action/src/access/access';
import type { IOperationDefinition } from '../../server-action/src/access/access';
import { SITE_PERMISSIONS } from '../../content/src/access';
import type { IProjectRoleState } from '../../tenancy/src/tenancy';
import type { TPeople } from '../../host-platform/src/host';

export function peopleOf(state: IProjectRoleState, operations: readonly IOperationDefinition[] = SITE_PERMISSIONS): TPeople {
  const policy = new RolePolicy(state.projectId, state.roles, state.scopeIds, operations);
  const people = new Map<string, ReturnType<RolePolicy['expand']>>();
  for (const id of new Set(state.members.map(({ userId }) => userId))) {
    const assignments = state.members.filter(({ userId }) => userId === id).map(({ roleId }) => ({ roleId }));
    const may = policy.expand(assignments);
    if (may.length) people.set(id, may);
  }
  return people;
}
