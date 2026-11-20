import { IdentityError } from '@mosetta/identity';
import type { SqlProjectInvitations } from '@mosetta/tenancy';

/** Shared public command parser; project selection is fixed separately by the host. */
export async function invitationCommand(here: SqlProjectInvitations, projectId: string, input: unknown, origin: string): Promise<unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new IdentityError('INVALID_REQUEST');
  const body = input as Record<string, unknown>;
  if (body.do === 'list' && Object.keys(body).length === 1) return here.list(projectId);
  if (body.do === 'create' && Object.keys(body).length === 3 && Object.keys(body).every((key) => ['do', 'revision', 'roleIds'].includes(key))) {
    const made = await here.create(projectId, body.revision as number, body.roleIds as string[]);
    return { id: made.id, expiresAtMs: made.expiresAtMs, url: origin + '/invite?secret=' + made.secret };
  }
  if (body.do === 'revoke' && Object.keys(body).length === 3 && Object.keys(body).every((key) => ['do', 'revision', 'id'].includes(key))
    && Number.isSafeInteger(body.revision) && typeof body.id === 'string') {
    await here.revoke(projectId, body.revision as number, body.id); return { revoked: true };
  }
  throw new IdentityError('INVALID_REQUEST');
}
