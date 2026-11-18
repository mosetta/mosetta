import { IdentityError, GrantCeilings } from '@mosetta/identity';
import type { IIdentityCode, IIdentityCodeBinding, IIdentityCodes } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';

interface ICodeRow {
  hash: string;
  mode: 'browser' | 'program';
  client_id: string;
  redirect_uri: string;
  challenge: string;
  person_id: string;
  session_id: string;
  label: string;
  ceiling: string | null;
  created_at: number;
  expires_at: number;
}

/** Codes are hashed and consumed once in the primary registry, across workers and restarts. */
export class SqlIdentityCodes implements IIdentityCodes {
  constructor(private readonly db: ISqlDatabase) {}

  async create(code: IIdentityCode): Promise<void> {
    try {
      const result = await this.db.batch([
        this.db.prepare('DELETE FROM identity_codes WHERE expires_at <= ?').bind(code.createdAt),
        this.db.prepare('INSERT INTO identity_codes '
          + '(hash, mode, client_id, redirect_uri, challenge, person_id, session_id, label, ceiling, created_at, expires_at) '
          + 'SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM identity_sessions s WHERE s.id = ? AND s.person_id = ? '
          + 'AND s.kind = \'session\' AND s.revoked_at IS NULL AND s.created_at <= ? AND s.expires_at > ?')
          .bind(code.hash, code.mode, code.clientId, code.redirectUri, code.challenge, code.personId, code.sessionId,
            code.label, code.ceiling === null ? null : JSON.stringify(code.ceiling), code.createdAt, code.expiresAt,
            code.sessionId, code.personId, code.createdAt, code.createdAt),
      ]);
      if (result[1].meta.changes !== 1) throw new IdentityError('INVALID_PASS');
    } catch (error) {
      if (error instanceof IdentityError) throw error;
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async inspect(hash: string, binding: IIdentityCodeBinding, now: number): Promise<IIdentityCode | null> {
    try {
      const row = await this.db.prepare('SELECT * FROM identity_codes WHERE hash = ? AND mode = ? AND client_id = ? '
        + 'AND redirect_uri = ? AND challenge = ? AND expires_at > ? '
        + 'AND EXISTS (SELECT 1 FROM identity_sessions s WHERE s.id = identity_codes.session_id '
        + 'AND s.person_id = identity_codes.person_id AND s.kind = \'session\' AND s.revoked_at IS NULL AND s.expires_at > ?)')
        .bind(hash, binding.mode, binding.clientId, binding.redirectUri, binding.challenge, now, now).first<ICodeRow>();
      if (!row) return null;
      const ceiling = row.ceiling === null ? null : GrantCeilings.parse(JSON.parse(row.ceiling) as unknown);
      if (row.mode === 'browser' ? row.ceiling !== null : ceiling === null) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return { hash: row.hash, mode: row.mode, clientId: row.client_id, redirectUri: row.redirect_uri, challenge: row.challenge,
        personId: row.person_id, sessionId: row.session_id, label: row.label, ceiling, createdAt: row.created_at, expiresAt: row.expires_at };
    } catch (error) {
      if (error instanceof IdentityError) throw error;
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async consume(hash: string, binding: IIdentityCodeBinding, now: number): Promise<IIdentityCode | null> {
    try {
      const row = await this.db.prepare('DELETE FROM identity_codes WHERE hash = ? AND mode = ? AND client_id = ? '
        + 'AND redirect_uri = ? AND challenge = ? AND expires_at > ? '
        + 'AND EXISTS (SELECT 1 FROM identity_sessions s WHERE s.id = identity_codes.session_id '
        + 'AND s.person_id = identity_codes.person_id AND s.kind = \'session\' AND s.revoked_at IS NULL AND s.expires_at > ?) RETURNING *')
        .bind(hash, binding.mode, binding.clientId, binding.redirectUri, binding.challenge, now, now).first<ICodeRow>();
      if (!row) return null;
      const ceiling = row.ceiling === null ? null : GrantCeilings.parse(JSON.parse(row.ceiling) as unknown);
      if (row.mode === 'browser' ? row.ceiling !== null : ceiling === null) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return { hash: row.hash, mode: row.mode, clientId: row.client_id, redirectUri: row.redirect_uri, challenge: row.challenge,
        personId: row.person_id, sessionId: row.session_id, label: row.label, ceiling, createdAt: row.created_at, expiresAt: row.expires_at };
    } catch (error) {
      if (error instanceof IdentityError) throw error;
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
