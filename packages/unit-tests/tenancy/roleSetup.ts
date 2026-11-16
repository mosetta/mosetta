import { SITE_PERMISSIONS } from '../../content/src/permissionCatalogue';
import type { IProjectRegistry, IUserRef, TRoleChange } from '../../tenancy/src/tenancy';

/** Arrange verified identities explicitly; pending login placeholders are never role assignees. */
export async function verifyPerson(registry: IProjectRegistry, projectId: string, person: IUserRef): Promise<void> {
  const state = await registry.roleState(projectId, [person.id]);
  if (!state || state.humanIds.includes(person.id)) return;
  const known = await registry.user(person);
  if (!known) throw new Error('unknown test person');
  await registry.signIn({ issuer: known.via, subject: `test:${known.id}`, login: known.login });
}

export async function roleChange(registry: IProjectRegistry, projectId: string, actor: IUserRef, change: TRoleChange) {
  await verifyPerson(registry, projectId, actor);
  const before = await registry.roleState(projectId);
  return registry.changeRoles(projectId, before?.revision ?? 1, { userId: actor.id }, change, SITE_PERMISSIONS);
}

/** Test arrangement only; production writes require the authenticated actor and form revision. */
export async function assignRole(registry: IProjectRegistry, projectId: string, person: IUserRef, roleId = 'editor'): Promise<void> {
  const owner = (await registry.members(projectId)).find((member) => member.roleId === 'owner')?.user;
  if (!owner) throw new Error('test project has no initial owner');
  await verifyPerson(registry, projectId, person);
  const result = await roleChange(registry, projectId, owner, { do: 'assign', roleId, userId: person.id });
  if (!result.ok) throw new Error(result.code);
}
