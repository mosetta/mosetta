import { IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import { RESOURCE_AUTHORITY_CTE, RESOURCE_FAMILY_GUARD } from '../resources/reserveSql';
import { ROOT_SOURCE_POLICY_GUARD, rootSourceGuardValues } from './sqlSourcePolicies';
import type { IPlatformInteractiveActor } from './sqlPlatformGuard';

/** One primary snapshot after all asynchronous preparation, immediately before protected I/O. */
export class SqlPlatformIdentity {
  constructor(private readonly database: ISqlDatabase) {}

  async confirm(actor: IPlatformInteractiveActor, interactive = false): Promise<void> {
    if (interactive && actor.proof.kind !== 'session') throw new IdentityError('FORBIDDEN');
    try {
      const row = await this.database.prepare(`${RESOURCE_AUTHORITY_CTE}SELECT 1 AS allowed
        FROM input i, clock t JOIN identity_sessions s ON s.id = json_extract(i.authority, '$.proof.sessionId')
        WHERE s.person_id = json_extract(i.authority, '$.proof.personId') AND s.revoked_at IS NULL
        AND s.created_at <= json_extract(i.authority, '$.proof.issuedAt')
        AND s.expires_at >= json_extract(i.authority, '$.proof.expiresAt') AND s.expires_at * 1000 > t.now_ms
        AND json_extract(i.authority, '$.proof.expiresAt') * 1000 > t.now_ms
        AND (1 = 1 ${RESOURCE_FAMILY_GUARD})
        AND ${ROOT_SOURCE_POLICY_GUARD}
        AND EXISTS (SELECT 1 FROM identities WHERE user_id = s.person_id AND subject IS NOT NULL)`)
        .bind(JSON.stringify({ proof: actor.proof }), '{}', '', '', ...rootSourceGuardValues('platform', actor.sourcePolicy)).first();
      if (!row) throw new IdentityError('INVALID_PASS');
    } catch (error) {
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
