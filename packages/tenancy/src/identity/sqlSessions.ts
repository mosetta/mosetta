import { IdentityError } from '@mosetta/identity';
import type { IIdentitySession, IIdentitySessions } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';

interface ISessionRow {
  id: string;
  person_id: string;
  kind: 'session' | 'program';
  grant_id: string | null;
  label: string;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
}

/** One authoritative transaction rotates refresh or revokes the family on reuse. */
export class SqlIdentitySessions implements IIdentitySessions {
  constructor(private readonly db: ISqlDatabase) {}

  private static session(row: ISessionRow): IIdentitySession {
    return { id: row.id, personId: row.person_id, kind: row.kind, label: row.label, createdAt: row.created_at,
      expiresAt: row.expires_at, revokedAt: row.revoked_at, ...(row.grant_id ? { grantId: row.grant_id } : {}) };
  }

  async create(session: IIdentitySession, hash: string): Promise<void> {
    try {
      await this.db.batch([
        this.db.prepare('INSERT INTO identity_sessions (id, person_id, kind, grant_id, label, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .bind(session.id, session.personId, session.kind, session.grantId ?? null, session.label, session.createdAt, session.expiresAt, session.revokedAt),
        this.db.prepare('INSERT INTO identity_refresh (hash, session_id, used_at, previous_hash) VALUES (?, ?, NULL, NULL)').bind(hash, session.id),
      ]);
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async rotate(hash: string, replacement: string, now: number): Promise<IIdentitySession | null> {
    try {
      const result = await this.db.batch([
        this.db.prepare('UPDATE identity_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE id IN (SELECT session_id FROM identity_refresh WHERE hash = ? AND used_at IS NOT NULL)')
          .bind(now, hash),
        this.db.prepare('INSERT INTO identity_refresh (hash, session_id, used_at, previous_hash) '
          + 'SELECT ?, r.session_id, NULL, ? FROM identity_refresh r JOIN identity_sessions s ON s.id = r.session_id '
          + 'WHERE r.hash = ? AND r.used_at IS NULL AND s.revoked_at IS NULL AND s.expires_at > ?')
          .bind(replacement, hash, hash, now),
        this.db.prepare('UPDATE identity_refresh SET used_at = ? WHERE hash = ? AND used_at IS NULL '
          + 'AND EXISTS (SELECT 1 FROM identity_refresh next WHERE next.hash = ? AND next.previous_hash = ?)')
          .bind(now, hash, replacement, hash),
      ]);
      if (result[1].meta.changes !== 1 || result[2].meta.changes !== 1) return null;
      const row = await this.db.prepare('SELECT s.* FROM identity_sessions s JOIN identity_refresh r ON r.session_id = s.id WHERE r.hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?')
        .bind(replacement, now).first<ISessionRow>();
      return row ? SqlIdentitySessions.session(row) : null;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async read(id: string): Promise<IIdentitySession | null> {
    try {
      const row = await this.db.prepare('SELECT * FROM identity_sessions WHERE id = ?').bind(id).first<ISessionRow>();
      return row ? SqlIdentitySessions.session(row) : null;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async list(personId: string): Promise<readonly IIdentitySession[]> {
    try {
      const rows = await this.db.prepare('SELECT * FROM identity_sessions WHERE person_id = ? ORDER BY created_at DESC, id').bind(personId).all<ISessionRow>();
      return rows.results.map(SqlIdentitySessions.session);
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async revoke(id: string, personId: string, now: number): Promise<boolean> {
    try {
      const row = await this.db.prepare('UPDATE identity_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ? AND person_id = ? RETURNING id')
        .bind(now, id, personId).first<{ id: string }>();
      return row !== null;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
