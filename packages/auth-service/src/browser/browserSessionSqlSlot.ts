import type { ISqlDatabase } from '@mosetta/tenancy';
import type { IAccountAttemptStorage } from './accountProgram';
import type {
  IBrowserLoginRow,
  IBrowserSessionRow,
  IBrowserSessionSlotStorage,
} from './browserSessionTypes';

export const SESSION_LOOKUP_SQL = 'SELECT * FROM browser_session WHERE slot_id = ?';

export interface ISqlBrowserSessionSlotOptions {
  readonly db: ISqlDatabase;
  readonly slotId: string;
  readonly ensureSchema: () => Promise<void>;
  readonly programStorage: IAccountAttemptStorage;
}

/** Portable per-slot CAS storage backed by a shared ISqlDatabase (D1, Node SQLite, Turso, or DO RPC). */
export class SqlBrowserSessionSlot implements IBrowserSessionSlotStorage {
  private readonly db: ISqlDatabase;

  readonly slotId: string;

  private readonly ensureSchema: () => Promise<void>;

  readonly programStorage: IAccountAttemptStorage;

  constructor(options: ISqlBrowserSessionSlotOptions) {
    this.db = options.db;
    this.slotId = options.slotId;
    this.ensureSchema = options.ensureSchema;
    this.programStorage = options.programStorage;
  }

  async readSession(): Promise<IBrowserSessionRow | null> {
    await this.ensureSchema();
    return this.db.prepare(SESSION_LOOKUP_SQL).bind(this.slotId).first<IBrowserSessionRow>();
  }

  async insertSessionIfEmpty(row: IBrowserSessionRow): Promise<boolean> {
    await this.ensureSchema();
    const inserted = await this.db.prepare(
      'INSERT OR IGNORE INTO browser_session '
      + '(slot_id, access, refresh, person_id, session_id, access_expires, session_expires, status, revision, claim_token, claim_expires_at) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL) RETURNING slot_id',
    ).bind(
      this.slotId, row.access, row.refresh, row.person_id, row.session_id,
      row.access_expires, row.session_expires, row.status, row.revision,
    ).first<{ slot_id: string }>();
    return inserted !== null;
  }

  async claimSessionRefresh(expectedRevision: number, claimToken: string, claimExpiresAt: number): Promise<IBrowserSessionRow | null> {
    await this.ensureSchema();
    return this.db.prepare(
      'UPDATE browser_session SET status = \'uncertain\', claim_token = ?, claim_expires_at = ? '
      + 'WHERE slot_id = ? AND status = \'ready\' AND revision = ? RETURNING *',
    ).bind(claimToken, claimExpiresAt, this.slotId, expectedRevision).first<IBrowserSessionRow>();
  }

  async commitSessionRefresh(claimToken: string, next: IBrowserSessionRow): Promise<boolean> {
    await this.ensureSchema();
    const updated = await this.db.prepare(
      'UPDATE browser_session SET access = ?, refresh = ?, person_id = ?, session_id = ?, '
      + 'access_expires = ?, session_expires = ?, status = \'ready\', revision = ?, claim_token = NULL, claim_expires_at = NULL '
      + 'WHERE slot_id = ? AND status = \'uncertain\' AND claim_token = ? RETURNING slot_id',
    ).bind(
      next.access, next.refresh, next.person_id, next.session_id,
      next.access_expires, next.session_expires, next.revision,
      this.slotId, claimToken,
    ).first<{ slot_id: string }>();
    return updated !== null;
  }

  async settleSessionUncertain(claimToken: string): Promise<boolean> {
    await this.ensureSchema();
    const updated = await this.db.prepare(
      'UPDATE browser_session SET claim_token = NULL, claim_expires_at = NULL '
      + 'WHERE slot_id = ? AND status = \'uncertain\' AND claim_token = ? RETURNING slot_id',
    ).bind(this.slotId, claimToken).first<{ slot_id: string }>();
    return updated !== null;
  }

  async expireSessionClaim(claimToken: string, nowMs: number): Promise<boolean> {
    await this.ensureSchema();
    const updated = await this.db.prepare(
      'UPDATE browser_session SET claim_token = NULL, claim_expires_at = NULL '
      + 'WHERE slot_id = ? AND status = \'uncertain\' AND claim_token = ? AND claim_expires_at IS NOT NULL AND claim_expires_at <= ? '
      + 'RETURNING slot_id',
    ).bind(this.slotId, claimToken, nowMs).first<{ slot_id: string }>();
    return updated !== null;
  }

  async deleteSessionIfClaimed(claimToken: string): Promise<boolean> {
    await this.ensureSchema();
    const deleted = await this.db.prepare(
      'DELETE FROM browser_session WHERE slot_id = ? AND status = \'uncertain\' AND claim_token = ? RETURNING slot_id',
    ).bind(this.slotId, claimToken).first<{ slot_id: string }>();
    return deleted !== null;
  }

  async readLogin(): Promise<IBrowserLoginRow | null> {
    await this.ensureSchema();
    return this.db.prepare('SELECT * FROM browser_login WHERE slot_id = ?').bind(this.slotId).first<IBrowserLoginRow>();
  }

  async createLoginIfEmpty(row: IBrowserLoginRow): Promise<boolean> {
    await this.ensureSchema();
    const inserted = await this.db.prepare(
      'INSERT OR IGNORE INTO browser_login '
      + '(slot_id, origin, verifier, state_hash, return_to, expires_at, status, code_hash, claim_token, claim_expires_at) '
      + 'SELECT ?, ?, ?, ?, ?, ?, \'pending\', NULL, NULL, NULL '
      + 'WHERE NOT EXISTS (SELECT 1 FROM browser_session WHERE slot_id = ?) '
      + 'RETURNING slot_id',
    ).bind(
      this.slotId, row.origin, row.verifier, row.state_hash, row.return_to, row.expires_at,
      this.slotId,
    ).first<{ slot_id: string }>();
    return inserted !== null;
  }

  async claimLogin(
    ...args: [stateHash: string, codeHash: string, claimToken: string, claimExpiresAt: number]
  ): Promise<IBrowserLoginRow | null> {
    const [stateHash, codeHash, claimToken, claimExpiresAt] = args;
    await this.ensureSchema();
    return this.db.prepare(
      'UPDATE browser_login SET status = \'uncertain\', code_hash = ?, claim_token = ?, claim_expires_at = ? '
      + 'WHERE slot_id = ? AND status = \'pending\' AND state_hash = ? AND verifier IS NOT NULL RETURNING *',
    ).bind(codeHash, claimToken, claimExpiresAt, this.slotId, stateHash).first<IBrowserLoginRow>();
  }

  async completeLoginAndWriteSession(claimToken: string, session: IBrowserSessionRow): Promise<boolean> {
    await this.ensureSchema();
    const results = await this.db.batch([
      this.db.prepare(
        'INSERT OR REPLACE INTO browser_session '
        + '(slot_id, access, refresh, person_id, session_id, access_expires, session_expires, status, revision, claim_token, claim_expires_at) '
        + 'SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL '
        + 'WHERE EXISTS (SELECT 1 FROM browser_login WHERE slot_id = ? AND status = \'uncertain\' AND claim_token = ?)',
      ).bind(
        this.slotId, session.access, session.refresh, session.person_id, session.session_id,
        session.access_expires, session.session_expires, session.status, session.revision,
        this.slotId, claimToken,
      ),
      this.db.prepare(
        'UPDATE browser_login SET status = \'complete\', verifier = NULL, claim_token = NULL, claim_expires_at = NULL '
        + 'WHERE slot_id = ? AND status = \'uncertain\' AND claim_token = ?',
      ).bind(this.slotId, claimToken),
    ]);
    return Number(results[1]?.meta.changes ?? 0) === 1;
  }

  async settleLoginUncertain(claimToken: string): Promise<boolean> {
    await this.ensureSchema();
    const updated = await this.db.prepare(
      'UPDATE browser_login SET claim_token = NULL, claim_expires_at = NULL '
      + 'WHERE slot_id = ? AND status = \'uncertain\' AND claim_token = ? RETURNING slot_id',
    ).bind(this.slotId, claimToken).first<{ slot_id: string }>();
    return updated !== null;
  }

  async expireLoginClaim(claimToken: string, nowMs: number): Promise<boolean> {
    await this.ensureSchema();
    const updated = await this.db.prepare(
      'UPDATE browser_login SET claim_token = NULL, claim_expires_at = NULL '
      + 'WHERE slot_id = ? AND status = \'uncertain\' AND claim_token = ? AND claim_expires_at IS NOT NULL AND claim_expires_at <= ? '
      + 'RETURNING slot_id',
    ).bind(this.slotId, claimToken, nowMs).first<{ slot_id: string }>();
    return updated !== null;
  }

  async deleteSessionAndLogin(): Promise<void> {
    await this.ensureSchema();
    await this.db.batch([
      this.db.prepare('DELETE FROM browser_session WHERE slot_id = ?').bind(this.slotId),
      this.db.prepare('DELETE FROM browser_login WHERE slot_id = ?').bind(this.slotId),
    ]);
  }
}
