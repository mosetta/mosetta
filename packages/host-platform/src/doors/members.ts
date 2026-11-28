// Role-management requests are checked and committed against one authoritative project revision.
// The authenticated actor comes from the host, never the JSON body. Assignments contain only a
// role ID; capabilities and scopes belong to its definition.
import { AccessPolicy, RolePolicy } from '@mosetta/server-action/access';
import type { IOperationDefinition } from '@mosetta/server-action/access';
import type { IPermissionDefinition } from '@mosetta/content/access';
import type { IMember, IProjectRoleState, IProjectScope, IRoleActor, TRoleChange, TRoleMutationResult } from '@mosetta/tenancy';

export const MEMBERS_PATH = '/__mosetta__/members';

export interface IMembersHere {
  state(): Promise<IProjectRoleState | null>;
  members(): Promise<readonly IMember[]>;
  scopes(): Promise<readonly IProjectScope[]>;
  permissions(): Promise<readonly IPermissionDefinition[]>;
  change(revision: number, actor: IRoleActor, change: TRoleChange, operations: readonly IOperationDefinition[]): Promise<TRoleMutationResult>;
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
const refusal = (status: number, code: string, message: string): Response => json(status, { error: { code, message } });

async function listed(here: IMembersHere, actor: IRoleActor) {
  const [state, members, scopes, permissions] = await Promise.all([here.state(), here.members(), here.scopes(), here.permissions()]);
  if (!state) return null;
  const people = new Map<string, { id: string; via: string; login: string; grants: { roleId: string }[] }>();
  for (const member of members) {
    const person = people.get(member.user.id) ?? { ...member.user, grants: [] };
    person.grants.push({ roleId: member.roleId });
    people.set(member.user.id, person);
  }
  // UI discovery only. The registry rechecks every scope and every affected capability on write.
  const policy = new RolePolicy(state.projectId, state.roles, state.scopeIds, permissions);
  const current = policy.expand(state.members.filter((member) => member.userId === actor.userId).map(({ roleId }) => ({ roleId })));
  const access = new AccessPolicy(state.projectId, state.scopeIds);
  const may = actor.ceiling === undefined ? current : access.intersect({ may: current }, actor.ceiling);
  return {
    projectId: state.projectId, revision: state.revision, people: [...people.values()], scopes, permissions,
    roles: state.roles.map((role) => ({ ...role, protected: role.id === 'owner' })),
    manage: access.any({ may }, 'roles.manage'), assign: access.any({ may }, 'roles.assign'),
  };
}

const MESSAGES: Record<string, string> = {
  NOT_ALLOWED: 'This change requires management or assignment authority in every affected scope and all capabilities of the role.',
  INVALID_CHANGE: 'Use a whole-role change: define, delete, assign, revoke or remove-member.',
  INVALID_ROLE: 'The role must use known operations, scopes and role IDs from this project without cycles.',
  PROTECTED_ROLE: 'The system Owner definition is protected.',
  ROLE_IN_USE: 'Remove the listed assignments, role inclusions and invitations before deleting this role.',
  NO_ROLE: 'This project has no such role.', NO_PERSON: 'The person must have a verified Mosetta identity; use an invitation for a new participant.',
  NOT_ASSIGNED: 'The person does not hold this role.', LAST_OWNER: 'A project must keep a human with universal access.',
  TOO_MANY_ROLES: 'A project can define at most 50 roles.', NO_PROJECT: 'This project no longer exists.',
  CONFLICT: 'Roles or scopes changed. Reload the current state before applying this change.',
};

function memberMutationStatus(code: string): number {
  if (code === 'NOT_ALLOWED') return 403;
  if (['NO_ROLE', 'NO_PERSON', 'NO_PROJECT'].includes(code)) return 404;
  if (['INVALID_CHANGE', 'INVALID_ROLE', 'TOO_MANY_ROLES'].includes(code)) return 400;
  return 409;
}

async function parseMembersBody(request: Request): Promise<{ revision: number; change: TRoleChange } | null> {
  let body: { revision?: unknown; change?: unknown } | null;
  try {
    body = await request.json() as typeof body;
  } catch {
    // fallback: malformed JSON body fails request validation
    return null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (Object.keys(body).some((key) => !['revision', 'change'].includes(key))) return null;
  if (!Number.isSafeInteger(body.revision) || typeof body.change !== 'object' || body.change === null) return null;
  return { revision: body.revision as number, change: body.change as TRoleChange };
}

export async function handleMembers(request: Request, here: IMembersHere | null | undefined, actor: IRoleActor): Promise<Response> {
  if (!here) return refusal(501, 'NO_MEMBERS', 'This host has no project role registry.');
  if (request.method === 'GET') return json(200, await listed(here, actor));
  if (request.method !== 'POST') return refusal(405, 'METHOD_NOT_ALLOWED', 'GET or POST');
  const parsed = await parseMembersBody(request);
  if (!parsed) {
    return refusal(400, 'INVALID_CHANGE', 'A request contains the revision read by the form and one change.');
  }
  const result = await here.change(parsed.revision, actor, parsed.change, await here.permissions());
  if (!result.ok) {
    return json(memberMutationStatus(result.code), {
      error: { code: result.code, message: MESSAGES[result.code], ...('uses' in result ? { uses: result.uses } : {}) },
    });
  }
  return json(200, await listed(here, actor));
}
