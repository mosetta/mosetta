import type { ISqlDatabase } from '../sql';
import type { IResourceAuthorityCheck, IResourceOwnership, IResourceSourcePolicy } from './model';
import { SqlResourceOwnership } from './sqlOwnership';
import type { IResourceOwnershipRow } from './sqlOwnership';
import {
  RESOURCE_AUTHORITY_CTE,
  RESOURCE_AUTHORITY_FROM,
  RESOURCE_AUTHORITY_JOINS,
  RESOURCE_CURRENT_GUARD,
  RESOURCE_FAMILY_GUARD,
  RESOURCE_SESSION_CTE,
  RESOURCE_SESSION_MATCH,
} from './reserveSql';

const CONFIRM_BATCH_CHUNK_SIZE = 200;

// Only these terms vary by resource. Keep them identical for both proof kinds.
const MATCH_OWNERSHIP = `JOIN resource_ownership r
  ON r.project_id = json_extract(e.value, '$.projectId')
 AND r.resource_id = json_extract(e.value, '$.resourceId')
 AND r.kind = json_extract(e.value, '$.kind')
 AND r.lookup_key = json_extract(e.value, '$.lookupKey')
 AND r.incarnation = json_extract(e.value, '$.incarnation')
 AND r.access_version = json_extract(e.value, '$.accessVersion')
 AND r.scope_id = json_extract(e.value, '$.scopeId')
 AND r.state = 'live'
`;

/** Private primary reads only. Never expose this SQL adapter or its authority input to an app. */
export class SqlResourceReadGuard {
  static readonly batchStatement = `${RESOURCE_AUTHORITY_CTE}SELECT r.resource_id
FROM input i, clock t, json_each(i.intent) e
${MATCH_OWNERSHIP}${RESOURCE_AUTHORITY_JOINS}WHERE (1 = 1 ${RESOURCE_CURRENT_GUARD}) AND (1 = 1 ${RESOURCE_FAMILY_GUARD})`;

  // Evaluate shared fences once per distinct project inside the same SQL snapshot.
  // A session proof still needs a live, grant-free session on the primary.
  static readonly sessionBatchStatement = `${RESOURCE_SESSION_CTE},
eligible AS MATERIALIZED (
 SELECT r.project_id FROM input i, clock t,
 (SELECT DISTINCT json_extract(value, '$.projectId') AS project_id FROM input, json_each(input.intent)) r
 ${RESOURCE_AUTHORITY_JOINS}WHERE (1 = 1 ${RESOURCE_CURRENT_GUARD}) AND ${RESOURCE_SESSION_MATCH}
)
SELECT r.resource_id FROM input i, json_each(i.intent) e
${MATCH_OWNERSHIP}JOIN eligible a ON a.project_id = r.project_id`;

  constructor(private readonly db: ISqlDatabase, private readonly sourcePolicy?: () => Promise<IResourceSourcePolicy>) {}

  async lookup(projectId: string, kind: string, lookupKey: string): Promise<IResourceOwnership | null> {
    const row = await this.db.prepare('SELECT * FROM resource_ownership WHERE project_id = ? AND kind = ? AND lookup_key = ? AND state = \'live\'')
      .bind(projectId, kind, lookupKey).first<IResourceOwnershipRow>();
    return row ? SqlResourceOwnership.of(row) : null;
  }

  async list(projectId: string, kind: string): Promise<readonly IResourceOwnership[]> {
    const rows = await this.db.prepare('SELECT * FROM resource_ownership WHERE project_id = ? AND kind = ? AND state = \'live\' ORDER BY lookup_key')
      .bind(projectId, kind).all<IResourceOwnershipRow>();
    return rows.results.map(SqlResourceOwnership.of);
  }

  /** Same SQL clock/family/source fence as mutations, with the exact saved ownership tuple. */
  async confirm(ownership: IResourceOwnership, check: IResourceAuthorityCheck): Promise<boolean> {
    const authority = this.sourcePolicy ? { ...check, sourcePolicy: await this.sourcePolicy() } : check;
    const result = await this.db.prepare(`${RESOURCE_AUTHORITY_CTE}SELECT 1 AS allowed ${RESOURCE_AUTHORITY_FROM}
WHERE r.project_id = json_extract(i.intent, '$.projectId') AND r.resource_id = json_extract(i.intent, '$.resourceId')
 AND r.kind = json_extract(i.intent, '$.kind') AND r.lookup_key = json_extract(i.intent, '$.lookupKey')
 AND r.incarnation = json_extract(i.intent, '$.incarnation') AND r.access_version = json_extract(i.intent, '$.accessVersion')
 AND r.scope_id = json_extract(i.intent, '$.scopeId') AND r.state = 'live'
${RESOURCE_CURRENT_GUARD}${RESOURCE_FAMILY_GUARD}`).bind(JSON.stringify(authority), JSON.stringify(ownership), '', JSON.stringify(check.proof)).first<{ allowed: number }>();
    return result?.allowed === 1;
  }

  /** For large media libraries, re-read one project snapshot and intersect the exact
   * ownership tuples in Root. The SQL parameter size stays independent of asset count. */
  async confirmMediaBatch(ownerships: readonly IResourceOwnership[], check: IResourceAuthorityCheck): Promise<ReadonlySet<string>> {
    if (ownerships.length <= CONFIRM_BATCH_CHUNK_SIZE) return this.confirmBatch(ownerships, check);
    const authority = this.sourcePolicy ? { ...check, sourcePolicy: await this.sourcePolicy() } : check;
    const projectId = ownerships[0].projectId;
    const { results } = await this.db.prepare(`${RESOURCE_AUTHORITY_CTE}SELECT r.* ${RESOURCE_AUTHORITY_FROM}
      WHERE r.project_id=? AND r.kind IN ('media','pages','prefabs') AND r.state='live'
        AND (1 = 1 ${RESOURCE_CURRENT_GUARD}) AND (1 = 1 ${RESOURCE_FAMILY_GUARD})`)
      .bind(JSON.stringify(authority), '{}', '', JSON.stringify(check.proof), projectId).all<IResourceOwnershipRow>();
    const current = new Map(results.map((row) => [row.resource_id, row]));
    const allowed = new Set<string>();
    for (const held of ownerships) {
      const row = current.get(held.resourceId);
      if (row && held.state === 'live' && held.projectId === projectId && row.kind === held.kind
        && row.lookup_key === held.lookupKey && row.incarnation === held.incarnation
        && row.access_version === held.accessVersion && row.scope_id === held.scopeId) allowed.add(held.resourceId);
    }
    return allowed;
  }

  /** O(1)-SQL batch confirmation under the exact same live clock/family/source fence as single confirm(). */
  async confirmBatch(ownerships: readonly IResourceOwnership[], check: IResourceAuthorityCheck): Promise<ReadonlySet<string>> {
    const liveCandidates = ownerships.filter((item) => item.state === 'live');
    if (liveCandidates.length === 0) return new Set();
    const authority = this.sourcePolicy ? { ...check, sourcePolicy: await this.sourcePolicy() } : check;
    const authorityJson = JSON.stringify(authority);
    const proofJson = JSON.stringify(check.proof);
    const statement = check.proof.kind === 'session' ? SqlResourceReadGuard.sessionBatchStatement : SqlResourceReadGuard.batchStatement;
    const allowed = new Set<string>();
    for (let offset = 0; offset < liveCandidates.length; offset += CONFIRM_BATCH_CHUNK_SIZE) {
      const chunk = liveCandidates.slice(offset, offset + CONFIRM_BATCH_CHUNK_SIZE);
      const { results } = await this.db.prepare(statement)
        .bind(authorityJson, JSON.stringify(chunk), '', proofJson)
        .all<{ resource_id: string }>();
      for (const row of results) allowed.add(row.resource_id);
    }
    return allowed;
  }
}
