import { IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import { RESOURCE_AUTHORITY_CTE, RESOURCE_FAMILY_GUARD } from '../resources/reserveSql';
import { ROOT_SOURCE_POLICY_GUARD, rootSourceGuardValues } from './sqlSourcePolicies';
import type { IPlatformInteractiveActor } from './sqlPlatformGuard';
import type { IPerson } from '../model';

/** One primary snapshot after all asynchronous preparation, immediately before protected I/O. */
export class SqlPlatformIdentity {
  constructor(private readonly database: ISqlDatabase) {}

  async confirm(actor: IPlatformInteractiveActor, interactive = false): Promise<IPerson> {
    if (interactive && actor.proof.kind !== 'session') throw new IdentityError('FORBIDDEN');
    try {
      const row = await this.database.prepare(`${RESOURCE_AUTHORITY_CTE}SELECT
        u.id AS id, u.login AS login, u.via AS via,
        (${ROOT_SOURCE_POLICY_GUARD}) AS source_ok
        FROM input i, clock t
        JOIN identity_sessions s ON s.id = json_extract(i.authority, '$.proof.sessionId')
        JOIN users u ON u.id = s.person_id
        WHERE s.person_id = json_extract(i.authority, '$.proof.personId') AND s.revoked_at IS NULL
        AND s.created_at <= json_extract(i.authority, '$.proof.issuedAt')
        AND s.expires_at >= json_extract(i.authority, '$.proof.expiresAt') AND s.expires_at * 1000 > t.now_ms
        AND json_extract(i.authority, '$.proof.expiresAt') * 1000 > t.now_ms
        AND (1 = 1 ${RESOURCE_FAMILY_GUARD})
        AND EXISTS (SELECT 1 FROM identities WHERE user_id = s.person_id AND subject IS NOT NULL)`)
        .bind(JSON.stringify({ proof: actor.proof }), '{}', '', '', ...rootSourceGuardValues('platform', actor.sourcePolicy))
        .first<{ id: string; login: string; via: string; source_ok: number }>();
      if (!row) throw new IdentityError('INVALID_PASS');
      if (!row.source_ok) throw new IdentityError('FORBIDDEN');
      return { id: row.id, login: row.login, via: row.via };
    } catch (error) {
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
