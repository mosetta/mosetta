import { AccessPassPolicy, GrantCeilings, IdentityError } from '@mosetta/identity';
import type { IAccessProof, IIdentityAccountCursor, IIdentityAccountFamilies, IIdentityAccountRecords, IIdentityAccountFamily } from '@mosetta/identity';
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

/** Private actor-bound views and revocation. No raw refresh token is selected by either method. */
export class SqlIdentityAccount implements IIdentityAccountRecords {
  constructor(private readonly db: ISqlDatabase) {}

  async list(proof: IAccessProof, before?: IIdentityAccountCursor): Promise<IIdentityAccountFamilies> {
    if (before && (!Number.isSafeInteger(before.createdAt) || before.createdAt < 0 || !AccessPassPolicy.text(before.id, 512))) throw new IdentityError('INVALID_REQUEST');
    try {
      const result = await this.db.prepare(`${actorCte}, items AS (
SELECT s.*, g.ceiling, a.last_verified_at_ms, a.last_verified_kind FROM identity_sessions s
JOIN actor own ON own.person_id = s.person_id
LEFT JOIN identity_grants g ON g.id = s.grant_id AND g.person_id = s.person_id AND g.session_id = s.id AND g.kind = 'program'
LEFT JOIN identity_session_activity a ON a.session_id = s.id AND a.person_id = s.person_id
WHERE (? IS NULL OR s.created_at < ? OR (s.created_at = ? AND s.id < ?)) ORDER BY s.created_at DESC, s.id DESC LIMIT 101)
SELECT (SELECT id FROM actor) AS actor_id, json_group_array(json_object('id', id, 'kind', kind, 'label', label,
 'createdAt', created_at, 'expiresAt', expires_at, 'revokedAt', revoked_at, 'clientId', client_id, 'grantId', grant_id,
 'ceiling', ceiling, 'lastVerifiedAtMs', last_verified_at_ms, 'lastVerifiedKind', last_verified_kind)) AS items FROM items`)
        .bind(JSON.stringify(proof), before?.createdAt ?? null, before?.createdAt ?? null, before?.createdAt ?? null, before?.id ?? null)
        .first<{ actor_id: string | null; items: string }>();
      if (!result?.actor_id) throw new IdentityError('INVALID_PASS');
      const rows = JSON.parse(result.items) as IFamilyRow[];
      const items = rows.slice(0, 100).map((row): IIdentityAccountFamily => {
        const ceiling = row.ceiling === null ? null : GrantCeilings.parse(JSON.parse(row.ceiling) as unknown);
        if (row.kind === 'program' && (!ceiling || !row.grantId) || row.kind === 'session' && row.grantId !== null) throw new IdentityError('IDENTITY_UNAVAILABLE');
        return { ...row, ceiling };
      });
      const last = items.at(-1);
      return { items, next: rows.length > 100 && last ? { createdAt: last.createdAt, id: last.id } : null };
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
}
