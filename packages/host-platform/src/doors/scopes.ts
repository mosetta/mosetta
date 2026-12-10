import { AccessPolicy, RolePolicy } from '@mosetta/server-action/access';
import type { IPermissionDefinition } from '@mosetta/content/access';
import type { IProjectRoleState, IProjectScope, IRoleActor, TScopeChange, TScopeMutationResult } from '@mosetta/tenancy';
import { IdentityBodies } from '@mosetta/identity';

export const SCOPES_PATH = '/__mosetta__/scopes';

export interface IScopesHere {
  state(): Promise<IProjectRoleState | null>;
  scopes(): Promise<readonly IProjectScope[]>;
  permissions(): Promise<readonly IPermissionDefinition[]>;
  change(revision: number, actor: IRoleActor, change: TScopeChange, operations: readonly IPermissionDefinition[]): Promise<TScopeMutationResult>;
}

const json = (status: number, value: unknown): Response => Response.json(value, { status, headers: { 'cache-control': 'no-store' } });
const failure = (status: number, code: string, message: string): Response => json(status, { error: { code, message } });

function isSameOriginScopeMutation(request: Request): boolean {
  const origin = new URL(request.url).origin;
  const originHeader = request.headers.get('origin');
  const fetchSite = request.headers.get('sec-fetch-site');
  if (originHeader !== null && originHeader !== origin) return false;
  return fetchSite === null || fetchSite === 'none' || fetchSite === 'same-origin';
}

function scopeFailureResponse(code: string): Response {
  const status = code === 'NOT_ALLOWED' ? 403
    : ['NO_PROJECT', 'NOT_FOUND'].includes(code) ? 404
      : ['CONFLICT', 'TITLE_TAKEN', 'PROTECTED_SCOPE', 'SCOPE_IN_USE'].includes(code) ? 409 : 400;
  const message = code === 'CONFLICT' ? 'Scopes or access changed. Reload before saving again.'
    : code === 'TITLE_TAKEN' ? 'Another scope already uses this title.'
      : code === 'PROTECTED_SCOPE' ? 'The default Common scope cannot be deleted.'
        : code === 'SCOPE_IN_USE' ? 'Remove or move all resources and role rules referencing this scope before deleting it.'
          : code === 'NOT_ALLOWED' ? 'This change requires scope creation or management access.' : 'The scope change could not be applied.';
  return failure(status, code, message);
}

async function handleScopeMutation(request: Request, here: IScopesHere, actor: IRoleActor): Promise<Response> {
  if (!isSameOriginScopeMutation(request)) return failure(403, 'CROSS_ORIGIN', 'Change scopes from this site.');
  let body: unknown;
  try {
    body = await IdentityBodies.json(request, 8192);
  } catch {
    // fallback: malformed or oversized JSON body maps to 400 INVALID_CHANGE
    return failure(400, 'INVALID_CHANGE', 'Use a bounded JSON request containing revision and change.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).some((key) => !['revision', 'change'].includes(key))) {
    return failure(400, 'INVALID_CHANGE', 'Use revision and change.');
  }
  const input = body as { revision?: unknown; change?: unknown };
  if (!Number.isSafeInteger(input.revision)) {
    return failure(400, 'INVALID_CHANGE', 'Reload the scope form before making a change.');
  }
  const result = await here.change(input.revision as number, actor, input.change as TScopeChange, await here.permissions());
  if (!result.ok) return scopeFailureResponse(result.code);
  return 'scopeId' in result ? json(200, { deletedScopeId: result.scopeId }) : json(200, { scope: result.scope });
}

async function handleScopeList(here: IScopesHere, actor: IRoleActor): Promise<Response> {
  const [state, scopes, operations] = await Promise.all([here.state(), here.scopes(), here.permissions()]);
  if (!state) return failure(404, 'NO_PROJECT', 'This project no longer exists.');
  const access = new AccessPolicy(state.projectId, state.scopeIds);
  const roles = new RolePolicy(state.projectId, state.roles, state.scopeIds, operations);
  const current = roles.expand(state.members.filter((one) => one.userId === actor.userId).map(({ roleId }) => ({ roleId })));
  const may = actor.ceiling === undefined ? current : access.intersect({ may: current }, actor.ceiling);
  if (!state.humanIds.includes(actor.userId) || !may.length) {
    return failure(403, 'NOT_ALLOWED', 'This list is for project participants.');
  }
  return json(200, {
    projectId: state.projectId,
    revision: state.revision,
    create: access.can({ may }, 'scopes.create', '*'),
    scopes: scopes.map((scope) => ({
      ...scope,
      resourceCount: scope.resourceCount ?? 0,
      manage: access.can({ may }, 'scopes.manage', scope.id),
    })),
  });
}

/** Definitions are visible to project participants; mutations use authoritative roles and a revision guard. */
export async function handleScopes(request: Request, here: IScopesHere | null | undefined, actor: IRoleActor): Promise<Response> {
  if (!here) return failure(501, 'NO_SCOPES', 'This host has no project scope registry.');
  if (request.method === 'POST') return handleScopeMutation(request, here, actor);
  if (request.method === 'GET') return handleScopeList(here, actor);
  return failure(405, 'METHOD_NOT_ALLOWED', 'GET or POST');
}
