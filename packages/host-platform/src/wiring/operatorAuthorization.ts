import { IdentityError } from '@mosetta/identity';
import { AccessPolicy } from '@mosetta/server-action/access';
import { databaseOf } from '@mosetta/server-action/server';
import type { IApiIdentity } from '../platform/apiAccess';
import type { IApiMigrationTarget } from './apiWiringConfig';

export async function authorizeOperator(request: Request, identity: IApiIdentity, target: IApiMigrationTarget): Promise<void> {
  const url = new URL(request.url);
  const caller = await identity.caller(target.cabinetProjectId, { fresh: true });
  const policy = new AccessPolicy(target.cabinetProjectId, caller.current.scopeIds);
  if (policy.can(caller.current, target.operatorPermission, '*')) return;
  // The operator must authorize the rename before its grant can carry the new permission.
  if (url.pathname === '/v1/operator/migrate' && request.method === 'POST' && !url.search
    && target.operatorPermission === '@mosetta/platform.operate' && policy.can(caller.current, '@mosetta/cabinet.operate', '*')) {
    const row = await databaseOf(target.open()).prepare('SELECT subdomain FROM projects WHERE id = ?')
      .bind(target.cabinetProjectId).first<{ subdomain: string }>();
    if (row?.subdomain === 'cabinet') return;
  }
  throw new IdentityError('FORBIDDEN');
}
