import type { IAccessProof } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';

/** Invoked only after a full verified Root check, never directly by a public request. */
export class SqlIdentityActivity {
  constructor(private readonly db: ISqlDatabase) {}

  async record(proof: IAccessProof, checkedAtMs: number): Promise<void> {
    await this.db.prepare('INSERT INTO identity_session_activity (session_id, person_id, last_verified_at_ms, last_verified_kind) '
      + 'SELECT id, person_id, ?, ? FROM identity_sessions WHERE id = ? AND person_id = ? AND revoked_at IS NULL '
      + 'AND created_at <= ? AND created_at * 1000 <= ? AND expires_at >= ? AND expires_at * 1000 > ? '
      + 'AND ? <= CAST(strftime(\'%s\', \'now\') AS INTEGER) * 1000 + 999 '
      + 'ON CONFLICT (session_id) DO UPDATE SET last_verified_at_ms = excluded.last_verified_at_ms, last_verified_kind = excluded.last_verified_kind '
      + 'WHERE identity_session_activity.person_id = excluded.person_id AND identity_session_activity.last_verified_at_ms <= excluded.last_verified_at_ms - 60000')
      .bind(checkedAtMs, proof.kind, proof.sessionId, proof.personId, proof.issuedAt, checkedAtMs, proof.expiresAt, checkedAtMs, checkedAtMs).run();
  }
}
