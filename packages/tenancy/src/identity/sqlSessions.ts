import { IdentityError, IdentityGrantPolicy, ProgramFamilyApproval } from '@mosetta/identity';
import type { IIdentityGrant, IIdentityGrants, IIdentitySession, IIdentitySessions, IIdentityCode } from '@mosetta/identity';
import type { ISqlDatabase, ISqlStatement } from '../sql';

interface ISessionRow {
  id: string;
  person_id: string;
  kind: 'session' | 'program';
  grant_id: string | null;
  client_id: string | null;
  label: string;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
}

interface IGrantRow {
  id: string;
  person_id: string;
  session_id: string;
  kind: string;
  audience: string;
  ceiling: string;
  issued_at: number;
  expires_at: number;
  revoked_at: number | null;
  parent_id: string | null;
  parent_token_id: string | null;
}

interface IFamilyRow extends ISessionRow {
  family_id: string | null;
  family_person_id: string;
  family_session_id: string;
  family_kind: string;
  family_audience: string;
  family_ceiling: string;
  family_issued_at: number;
  family_expires_at: number;
  family_revoked_at: number | null;
  family_parent_id: string | null;
  family_parent_token_id: string | null;
}

/** One authoritative transaction rotates refresh or revokes the family on reuse. */
export class SqlIdentitySessions implements IIdentitySessions, IIdentityGrants {
  static readonly sessionStatement = 'SELECT * FROM identity_sessions WHERE id = ?';

  static readonly familyStatement = `WITH RECURSIVE chain AS (
 SELECT g.*, 0 AS depth FROM identity_grants g WHERE g.id = ?
 UNION ALL
 SELECT p.*, c.depth + 1 FROM identity_grants p JOIN chain c ON p.id = c.parent_id WHERE c.depth < 8
)
SELECT s.*, g.id AS family_id, g.person_id AS family_person_id, g.session_id AS family_session_id,
 g.kind AS family_kind, g.audience AS family_audience, g.ceiling AS family_ceiling,
 g.issued_at AS family_issued_at, g.expires_at AS family_expires_at, g.revoked_at AS family_revoked_at,
 g.parent_id AS family_parent_id, g.parent_token_id AS family_parent_token_id
FROM identity_sessions s LEFT JOIN chain g ON 1 = 1 WHERE s.id = ?`;

  constructor(private readonly db: ISqlDatabase) {}

  private static session(row: ISessionRow): IIdentitySession {
    return { id: row.id, personId: row.person_id, kind: row.kind, label: row.label, createdAt: row.created_at,
      expiresAt: row.expires_at, revokedAt: row.revoked_at, ...(row.grant_id ? { grantId: row.grant_id } : {}),
      ...(row.client_id === null ? {} : { clientId: row.client_id }) };
  }

  private static grantRecord(row: IGrantRow): IIdentityGrant | null {
    let ceiling: unknown;
    try {
      ceiling = JSON.parse(row.ceiling) as unknown;
    } catch {
      // fallback: corrupt stored consent never becomes an unrestricted grant
      return null;
    }
    return IdentityGrantPolicy.copy({ id: row.id, personId: row.person_id, sessionId: row.session_id, kind: row.kind,
      audience: row.audience, ceiling, issuedAt: row.issued_at, expiresAt: row.expires_at, revokedAt: row.revoked_at,
      ...(row.parent_id === null ? {} : { parentId: row.parent_id }), ...(row.parent_token_id === null ? {} : { parentTokenId: row.parent_token_id }) });
  }

  private insertGrant(grant: IIdentityGrant): ISqlStatement {
    return this.db.prepare('INSERT INTO identity_grants (id, person_id, session_id, kind, audience, ceiling, issued_at, expires_at, revoked_at, parent_id, parent_token_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(grant.id, grant.personId, grant.sessionId, grant.kind, grant.audience, JSON.stringify(grant.ceiling), grant.issuedAt,
        grant.expiresAt, grant.revokedAt, grant.parentId ?? null, grant.parentTokenId ?? null);
  }

  async create(session: IIdentitySession, hash: string, grant: IIdentityGrant | null): Promise<void> {
    const valid = grant === null ? null : IdentityGrantPolicy.copy(grant);
    if (session.kind === 'program' ? !valid || valid.kind !== 'program' || valid.id !== session.grantId
      || valid.personId !== session.personId || valid.sessionId !== session.id || valid.expiresAt !== session.expiresAt
      || valid.issuedAt !== session.createdAt || valid.revokedAt !== null : grant !== null) throw new IdentityError('INVALID_ISSUANCE');
    try {
      const statements = [
        this.db.prepare('INSERT INTO identity_sessions (id, person_id, kind, grant_id, label, created_at, expires_at, revoked_at, client_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .bind(session.id, session.personId, session.kind, session.grantId ?? null, session.label, session.createdAt, session.expiresAt, session.revokedAt, session.clientId ?? null),
        this.db.prepare('INSERT INTO identity_refresh (hash, session_id, used_at, previous_hash) VALUES (?, ?, NULL, NULL)').bind(hash, session.id),
      ];
      if (valid) statements.push(this.insertGrant(valid));
      await this.db.batch(statements);
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async createProgram(
    ...args: [session: IIdentitySession, hash: string, grant: IIdentityGrant, approval: IIdentityCode, now: number]
  ): Promise<void> {
    const [session, hash, grant, approval, now] = args;
    if (!ProgramFamilyApproval.matches(session, grant, approval, now)) throw new IdentityError('INVALID_PASS');
    try {
      const result = await this.db.batch([
        this.db.prepare('INSERT INTO identity_sessions (id, person_id, kind, grant_id, label, created_at, expires_at, revoked_at, client_id) '
          + 'SELECT ?, ?, ?, ?, ?, ?, ?, NULL, ? FROM identity_sessions parent '
          + 'WHERE parent.id = ? AND parent.person_id = ? AND parent.kind = \'session\' AND parent.grant_id IS NULL '
          + 'AND parent.revoked_at IS NULL AND parent.created_at <= ? AND parent.expires_at > CAST(strftime(\'%s\', \'now\') AS INTEGER) '
          + 'AND ? > CAST(strftime(\'%s\', \'now\') AS INTEGER) AND ? <= CAST(strftime(\'%s\', \'now\') AS INTEGER)')
          .bind(session.id, session.personId, session.kind, session.grantId, session.label, session.createdAt, session.expiresAt, session.clientId,
            approval.sessionId, approval.personId, approval.createdAt, approval.expiresAt, approval.createdAt),
        this.db.prepare('INSERT INTO identity_refresh (hash, session_id, used_at, previous_hash) '
          + 'SELECT ?, id, NULL, NULL FROM identity_sessions WHERE id = ? AND person_id = ? AND changes() = 1')
          .bind(hash, session.id, session.personId),
        this.db.prepare('INSERT INTO identity_grants (id, person_id, session_id, kind, audience, ceiling, issued_at, expires_at, revoked_at, parent_id, parent_token_id) '
          + 'SELECT ?, ?, id, ?, ?, ?, ?, ?, NULL, NULL, NULL FROM identity_sessions WHERE id = ? AND person_id = ? AND changes() = 1')
          .bind(grant.id, grant.personId, grant.kind, grant.audience, JSON.stringify(grant.ceiling), grant.issuedAt, grant.expiresAt, session.id, session.personId),
      ]);
      if (result.some((one) => one.meta.changes !== 1)) throw new IdentityError('INVALID_PASS');
    } catch (error) {
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async branch(
    ...args: [sessionId: string, personId: string, refreshHash: string, now: number]
  ): Promise<IIdentitySession | null> {
    const [sessionId, personId, refreshHash, now] = args;
    try {
      const inserted = await this.db.prepare('INSERT INTO identity_refresh (hash, session_id, used_at, previous_hash) '
        + 'SELECT ?, s.id, NULL, NULL FROM identity_sessions s WHERE s.id = ? AND s.person_id = ? '
        + 'AND s.kind = \'session\' AND s.revoked_at IS NULL AND s.expires_at > ?')
        .bind(refreshHash, sessionId, personId, now).run();
      if (inserted.meta.changes !== 1) return null;
      const session = await this.read(sessionId);
      return session?.revokedAt === null && session.expiresAt > now ? session : null;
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
          + 'WHERE r.hash = ? AND r.used_at IS NULL AND s.revoked_at IS NULL AND s.expires_at > ? '
          + 'AND (s.kind = \'session\' OR EXISTS (SELECT 1 FROM identity_grants g WHERE g.id = s.grant_id AND g.session_id = s.id '
          + 'AND g.person_id = s.person_id AND g.kind = \'program\' AND g.revoked_at IS NULL AND g.expires_at > ?))')
          .bind(replacement, hash, hash, now, now),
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
      const row = await this.db.prepare(SqlIdentitySessions.sessionStatement).bind(id).first<ISessionRow>();
      return row ? SqlIdentitySessions.session(row) : null;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async readFamily(sessionId: string, leafGrantId?: string): Promise<{
    readonly session: IIdentitySession | null;
    readonly grants: readonly (IIdentityGrant | null)[];
  }> {
    try {
      // A browser proof has no grant leaf. Read the live session once, including
      // kind, expiry and revocation, without constructing an empty grant chain.
      if (leafGrantId === undefined) return { session: await this.read(sessionId), grants: [] };
      // Nine rows match CurrentIdentity's bound. Its unchanged traversal rejects cycles,
      // missing parents and truncated chains; SQL never filters malformed or revoked rows.
      const rows = await this.db.prepare(SqlIdentitySessions.familyStatement).bind(leafGrantId, sessionId).all<IFamilyRow>();
      return { session: rows.results.length ? SqlIdentitySessions.session(rows.results[0]) : null,
        grants: rows.results.filter((row) => row.family_id !== null).map((row) => SqlIdentitySessions.grantRecord({
          id: row.family_id!, person_id: row.family_person_id, session_id: row.family_session_id, kind: row.family_kind,
          audience: row.family_audience, ceiling: row.family_ceiling, issued_at: row.family_issued_at, expires_at: row.family_expires_at,
          revoked_at: row.family_revoked_at, parent_id: row.family_parent_id, parent_token_id: row.family_parent_token_id,
        })) };
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async readRefresh(hash: string): Promise<IIdentitySession | null> {
    try {
      const row = await this.db.prepare('SELECT s.* FROM identity_sessions s JOIN identity_refresh r ON r.session_id = s.id WHERE r.hash = ?')
        .bind(hash).first<ISessionRow>();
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

  async grant(id: string): Promise<IIdentityGrant | null> {
    try {
      const row = await this.db.prepare('SELECT * FROM identity_grants WHERE id = ?').bind(id).first<IGrantRow>();
      return row ? SqlIdentitySessions.grantRecord(row) : null;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async createGrant(grant: IIdentityGrant): Promise<void> {
    const valid = IdentityGrantPolicy.copy(grant);
    if (!valid || valid.kind !== 'delegated' || valid.revokedAt !== null) throw new IdentityError('INVALID_ISSUANCE');
    try {
      const row = await this.db.prepare('INSERT INTO identity_grants '
        + '(id, person_id, session_id, kind, audience, ceiling, issued_at, expires_at, revoked_at, parent_id, parent_token_id) '
        + 'SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ? FROM identity_sessions s '
        + 'WHERE s.id = ? AND s.person_id = ? AND s.revoked_at IS NULL AND s.created_at <= ? AND s.expires_at >= ? AND s.expires_at > ? '
        + 'AND ((? IS NULL AND s.kind = \'session\') OR EXISTS (SELECT 1 FROM identity_grants p '
        + 'WHERE p.id = ? AND p.person_id = s.person_id AND p.session_id = s.id AND p.revoked_at IS NULL AND p.issued_at <= ? AND p.expires_at >= ?)) '
        + 'RETURNING id')
        .bind(valid.id, valid.personId, valid.sessionId, valid.kind, valid.audience, JSON.stringify(valid.ceiling), valid.issuedAt,
          valid.expiresAt, valid.parentId ?? null, valid.parentTokenId, valid.sessionId, valid.personId,
          valid.issuedAt, valid.expiresAt, valid.issuedAt, valid.parentId ?? null, valid.parentId ?? null, valid.issuedAt, valid.expiresAt)
        .first<{ id: string }>();
      if (!row) throw new IdentityError('INVALID_ISSUANCE');
    } catch (error) {
      if (error instanceof IdentityError) throw error;
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async revokeGrant(id: string, personId: string, now: number): Promise<boolean> {
    try {
      const result = await this.db.batch([
        this.db.prepare('UPDATE identity_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE id IN '
          + '(SELECT session_id FROM identity_grants WHERE id = ? AND person_id = ? AND kind = \'program\')').bind(now, id, personId),
        this.db.prepare('UPDATE identity_grants SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ? AND person_id = ?').bind(now, id, personId),
      ]);
      return result[1].meta.changes === 1;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
