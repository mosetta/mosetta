import { AccessPassPolicy, GrantCeilings, IdentityError } from '@mosetta/identity';
import type { IAccessProof, IIdentityAccountCursor, IIdentityAccountFamilies, IIdentityAccountRecords, IIdentityAccountFamily } from '@mosetta/identity';
import type { IProjectAllowance } from '@mosetta/identity/authorization';
import type { ISqlDatabase } from '../sql';

const actorCte = `WITH input(proof) AS (VALUES (?)), clock(now_s) AS (SELECT CAST(strftime('%s', 'now') AS INTEGER)),
actor AS (SELECT a.* FROM identity_sessions a, input i, clock t WHERE a.id = json_extract(i.proof, '$.sessionId')
 AND a.person_id = json_extract(i.proof, '$.personId') AND a.kind = 'session' AND a.grant_id IS NULL AND a.revoked_at IS NULL
 AND json_extract(i.proof, '$.kind') = 'session' AND a.created_at <= json_extract(i.proof, '$.issuedAt')
 AND a.expires_at >= json_extract(i.proof, '$.expiresAt') AND a.expires_at > t.now_s
 AND json_extract(i.proof, '$.expiresAt') > t.now_s)
`;
interface IFamilyRow {
  id: string; kind: 'session' | 'program'; label: string; createdAt: number; expiresAt: number; revokedAt: number | null;
  clientId: string | null; grantId: string | null; ceiling: string | null; lastVerifiedAtMs: number | null; lastVerifiedKind: IIdentityAccountFamily['lastVerifiedKind'];
}

function toAccountFamily(row: IFamilyRow): IIdentityAccountFamily {
  const ceiling = row.ceiling === null ? null : GrantCeilings.parse(JSON.parse(row.ceiling) as unknown);
  if (row.kind === 'program' && (!ceiling || !row.grantId) || row.kind === 'session' && row.grantId !== null) throw new IdentityError('IDENTITY_UNAVAILABLE');
  return { ...row, ceiling };
}

function assertCursor(before: IIdentityAccountCursor | undefined): void {
  if (before && (!Number.isSafeInteger(before.createdAt) || before.createdAt < 0 || !AccessPassPolicy.text(before.id, 512))) {
    throw new IdentityError('INVALID_REQUEST');
  }
}

function toFamiliesResponse(result: { actor_id: string | null; project_names: string | null; items: string } | null): IIdentityAccountFamilies {
  if (!result?.actor_id) throw new IdentityError('INVALID_PASS');
  const rows = JSON.parse(result.items) as IFamilyRow[];
  const items = rows.slice(0, 100).map(toAccountFamily);
  const projectNames = result.project_names ? JSON.parse(result.project_names) as Record<string, string> : {};
  const last = items.at(-1);
  return { items, next: rows.length > 100 && last ? { createdAt: last.createdAt, id: last.id } : null, projectNames };
}

/** Private actor-bound views, revocation, ended-session cleanup, and program ceiling edits. No raw refresh token is selected. */
export class SqlIdentityAccount implements IIdentityAccountRecords {
  constructor(private readonly db: ISqlDatabase) {}

  async list(proof: IAccessProof, before?: IIdentityAccountCursor, kind?: IIdentityAccountFamily['kind']): Promise<IIdentityAccountFamilies> {
    assertCursor(before);
    const cursorAt = before?.createdAt ?? null;
    const cursorId = before?.id ?? null;
    try {
      const result = await this.db.prepare(`${actorCte}, items AS (
SELECT s.*, g.ceiling, a.last_verified_at_ms, a.last_verified_kind FROM identity_sessions s
JOIN actor own ON own.person_id = s.person_id
LEFT JOIN identity_grants g ON g.id = s.grant_id AND g.person_id = s.person_id AND g.session_id = s.id AND g.kind = 'program'
LEFT JOIN identity_session_activity a ON a.session_id = s.id AND a.person_id = s.person_id
WHERE s.dismissed_at IS NULL AND (? IS NULL OR s.kind = ?)
  AND (? IS NULL OR s.created_at < ? OR (s.created_at = ? AND s.id < ?)) ORDER BY s.created_at DESC, s.id DESC LIMIT 101)
SELECT (SELECT id FROM actor) AS actor_id,
 (SELECT json_group_object(id, subdomain) FROM projects WHERE id IN (
   SELECT json_extract(allowance.value, '$.projectId')
   FROM (SELECT ceiling FROM items ORDER BY created_at DESC, id DESC LIMIT 100) page, json_each(page.ceiling) allowance
 )) AS project_names,
 json_group_array(json_object('id', id, 'kind', kind, 'label', label,
 'createdAt', created_at, 'expiresAt', expires_at, 'revokedAt', revoked_at, 'clientId', client_id, 'grantId', grant_id,
 'ceiling', ceiling, 'lastVerifiedAtMs', last_verified_at_ms, 'lastVerifiedKind', last_verified_kind)) AS items FROM items`)
        .bind(JSON.stringify(proof), kind ?? null, kind ?? null, cursorAt, cursorAt, cursorAt, cursorId)
        .first<{ actor_id: string | null; project_names: string | null; items: string }>();
      return toFamiliesResponse(result);
    } catch (error) {
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async read(proof: IAccessProof, id: string): Promise<IIdentityAccountFamily | null> {
    try {
      const result = await this.db.prepare(`${actorCte}
SELECT (SELECT id FROM actor) AS actor_id,
 (SELECT json_object('id', s.id, 'kind', s.kind, 'label', s.label,
  'createdAt', s.created_at, 'expiresAt', s.expires_at, 'revokedAt', s.revoked_at, 'clientId', s.client_id,
  'grantId', s.grant_id, 'ceiling', g.ceiling, 'lastVerifiedAtMs', a.last_verified_at_ms, 'lastVerifiedKind', a.last_verified_kind)
  FROM identity_sessions s
  JOIN actor own ON own.person_id = s.person_id
  LEFT JOIN identity_grants g ON g.id = s.grant_id AND g.person_id = s.person_id AND g.session_id = s.id AND g.kind = 'program'
  LEFT JOIN identity_session_activity a ON a.session_id = s.id AND a.person_id = s.person_id
  WHERE s.id = ? AND s.dismissed_at IS NULL) AS item`)
        .bind(JSON.stringify(proof), id)
        .first<{ actor_id: string | null; item: string | null }>();
      if (!result?.actor_id) throw new IdentityError('INVALID_PASS');
      if (!result.item) return null;
      return toAccountFamily(JSON.parse(result.item) as IFamilyRow);
    } catch (error) {
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async revoke(proof: IAccessProof, id: string): Promise<boolean> {
    try {
      const row = await this.db.prepare(`${actorCte}UPDATE identity_sessions SET revoked_at = COALESCE(revoked_at, (SELECT now_s FROM clock))
WHERE id = ? AND person_id = (SELECT person_id FROM actor) RETURNING id`).bind(JSON.stringify(proof), id).first<{ id: string }>();
      // Every delegated descendant and refresh branch checks this same family before use.
      return !!row;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async dismiss(proof: IAccessProof, id: string): Promise<boolean> {
    try {
      const proofJson = JSON.stringify(proof);
      const result = await this.db.batch([
        this.db.prepare(`${actorCte}UPDATE identity_sessions
SET dismissed_at = COALESCE(dismissed_at, (SELECT now_s FROM clock))
WHERE id = ? AND person_id = (SELECT person_id FROM actor) AND id <> (SELECT id FROM actor)
  AND dismissed_at IS NULL AND (revoked_at IS NOT NULL OR expires_at <= (SELECT now_s FROM clock))`)
          .bind(proofJson, id),
        this.db.prepare(`${actorCte}DELETE FROM identity_refresh
WHERE session_id IN (SELECT id FROM identity_sessions WHERE id = ? AND person_id = (SELECT person_id FROM actor) AND dismissed_at IS NOT NULL)`)
          .bind(proofJson, id),
      ]);
      return result[0].meta.changes === 1;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async dismissEnded(proof: IAccessProof, kind: 'session' | 'program'): Promise<number> {
    try {
      const proofJson = JSON.stringify(proof);
      const result = await this.db.batch([
        this.db.prepare(`${actorCte}UPDATE identity_sessions
SET dismissed_at = COALESCE(dismissed_at, (SELECT now_s FROM clock))
WHERE person_id = (SELECT person_id FROM actor) AND kind = ? AND id <> (SELECT id FROM actor)
  AND dismissed_at IS NULL AND (revoked_at IS NOT NULL OR expires_at <= (SELECT now_s FROM clock))`)
          .bind(proofJson, kind),
        this.db.prepare(`${actorCte}DELETE FROM identity_refresh
WHERE session_id IN (SELECT id FROM identity_sessions WHERE person_id = (SELECT person_id FROM actor) AND kind = ? AND dismissed_at IS NOT NULL)`)
          .bind(proofJson, kind),
      ]);
      return result[0].meta.changes ?? 0;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async updateProgramCeiling(proof: IAccessProof, id: string, ceiling: readonly IProjectAllowance[]): Promise<boolean> {
    const parsed = GrantCeilings.parse(ceiling);
    if (!parsed?.length) throw new IdentityError('INVALID_REQUEST');
    try {
      const row = await this.db.prepare(`${actorCte}UPDATE identity_grants
SET ceiling = ?
WHERE person_id = (SELECT person_id FROM actor)
  AND session_id = ?
  AND kind = 'program'
  AND revoked_at IS NULL
  AND expires_at > (SELECT now_s FROM clock)
  AND id = (
    SELECT s.grant_id FROM identity_sessions s
    WHERE s.id = ? AND s.person_id = (SELECT person_id FROM actor)
      AND s.kind = 'program' AND s.revoked_at IS NULL
      AND s.dismissed_at IS NULL AND s.expires_at > (SELECT now_s FROM clock)
  )
RETURNING id`).bind(JSON.stringify(proof), JSON.stringify(parsed), id, id).first<{ id: string }>();
      return !!row;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
