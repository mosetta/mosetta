import { SITE_PERMISSIONS } from '@mosetta/content/access';
import type { IProjectAllowance } from '@mosetta/server-action/access';
import type { IDevContentEnv } from './devContentProject';
import type { IResource } from './devContentTransport';
import { noStoreJson } from './devUtils';

const common = { id: 'common', title: 'Common', description: 'The local project scope.', revision: 0 };
export const LOCAL_DEVELOPER = { id: 'local-developer', via: 'local', login: 'Developer' };
export const DEV_SCOPES_PATH = '/__mosetta__/scopes';
export const DEV_MEMBERS_PATH = '/__mosetta__/members';

export const resourceScope = (resource: IResource): string => resource.scopeId ?? common.id;

export function devScopesOf(env: IDevContentEnv): readonly typeof common[] {
  const scopes = env.DEV_ARCHIVE?.scopes ?? [];
  return scopes.some((scope) => scope.id === common.id) ? scopes : [common, ...scopes];
}

export function isDevScope(env: IDevContentEnv, scopeId: unknown): scopeId is string {
  return devScopesOf(env).some(({ id }) => id === scopeId);
}

export function devSiteAllowances(env: IDevContentEnv): IProjectAllowance[] {
  return [...devScopesOf(env), { id: '*' }].map(({ id: scopeId }) => ({ projectId: 'dev', permission: '*', scopeId }));
}

function devRoleCatalogue(env: IDevContentEnv) {
  const roles = env.DEV_ARCHIVE?.roles ?? [];
  return {
    projectId: 'dev', revision: 0, manage: false, assign: false,
    roles: [
      { projectId: 'dev', id: 'owner', title: 'Owner', allowances: [{ permission: '*', scopeId: '*' }], includes: [], protected: true },
      ...roles.filter(({ id }) => id !== 'owner').map((role) => ({ ...role, projectId: 'dev', protected: false })),
    ],
    scopes: devScopesOf(env), permissions: SITE_PERMISSIONS,
    people: [{ ...LOCAL_DEVELOPER, grants: [{ roleId: 'owner' }] }],
  };
}

export function handleDevScopeCatalogue(
  request: Request,
  env: IDevContentEnv,
  { authorized, path }: { readonly authorized: boolean; readonly path: string },
): Response | null {
  if (path !== DEV_SCOPES_PATH && !(path === DEV_MEMBERS_PATH && env.DEV_ARCHIVE)) return null;
  if (request.method !== 'GET') return noStoreJson(405, { error: { code: 'METHOD' } });
  if (env.DEV_ARCHIVE && !authorized) return noStoreJson(403, { error: { code: 'LOCAL_WRITE_PRINCIPAL_REQUIRED' } });
  if (path === DEV_MEMBERS_PATH) return noStoreJson(200, devRoleCatalogue(env));
  return noStoreJson(200, {
    revision: 0,
    create: false,
    scopes: devScopesOf(env).map((scope) => ({ ...scope, manage: false })),
  });
}
