import { IdentityError } from '@mosetta/identity';
import type { SqlProjectInvitations } from '@mosetta/tenancy';

export interface IInvitationCommandOptions {
  readonly invitations: SqlProjectInvitations;
  readonly projectId: string;
  readonly input: unknown;
  readonly origin: string;
}

/** Shared public command parser; project selection is fixed separately by the host. */
export class InvitationCommands {
  static async execute(options: IInvitationCommandOptions): Promise<unknown> {
    const { invitations, projectId, input, origin } = options;
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new IdentityError('INVALID_REQUEST');
    const body = input as Record<string, unknown>;
    const keys = Object.keys(body);
    if (body.do === 'list' && keys.length === 1) return invitations.list(projectId);
    if (body.do === 'create' && keys.length === 3 && keys.every((key) => ['do', 'revision', 'roleIds'].includes(key))) {
      const made = await invitations.create(projectId, body.revision as number, body.roleIds as string[]);
      return { id: made.id, expiresAtMs: made.expiresAtMs, url: origin + '/invite?secret=' + made.secret };
    }
    if (
      body.do === 'revoke'
      && keys.length === 3
      && keys.every((key) => ['do', 'revision', 'id'].includes(key))
      && Number.isSafeInteger(body.revision)
      && typeof body.id === 'string'
    ) {
      await invitations.revoke(projectId, body.revision as number, body.id);
      return { revoked: true };
    }
    throw new IdentityError('INVALID_REQUEST');
  }
}

/**
 * Shared public command parser; project selection is fixed separately by the host.
 * @deprecated Use `InvitationCommands.execute(...)` instead.
 */
export function invitationCommand(
  ...args: [here: SqlProjectInvitations, projectId: string, input: unknown, origin: string]
): Promise<unknown> {
  const [invitations, projectId, input, origin] = args;
  return InvitationCommands.execute({ invitations, projectId, input, origin });
}
