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
} from './reserveSql';

const CONFIRM_BATCH_CHUNK_SIZE = 200;

/** Private primary reads only. Never expose this SQL adapter or its authority input to an app. */
export class SqlResourceReadGuard {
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

  /** O(1)-SQL batch confirmation under the exact same live clock/family/source fence as single confirm(). */
  async confirmBatch(ownerships: readonly IResourceOwnership[], check: IResourceAuthorityCheck): Promise<ReadonlySet<string>> {
    const liveCandidates = ownerships.filter((item) => item.state === 'live');
    if (liveCandidates.length === 0) return new Set();
    const authority = this.sourcePolicy ? { ...check, sourcePolicy: await this.sourcePolicy() } : check;
    const authorityJson = JSON.stringify(authority);
    const proofJson = JSON.stringify(check.proof);
    const allowed = new Set<string>();
    const sql = `${RESOURCE_AUTHORITY_CTE}SELECT r.resource_id
FROM input i, clock t, json_each(i.intent) e
JOIN resource_ownership r
  ON r.project_id = json_extract(e.value, '$.projectId')
 AND r.resource_id = json_extract(e.value, '$.resourceId')
 AND r.kind = json_extract(e.value, '$.kind')
 AND r.lookup_key = json_extract(e.value, '$.lookupKey')
 AND r.incarnation = json_extract(e.value, '$.incarnation')
 AND r.access_version = json_extract(e.value, '$.accessVersion')
 AND r.scope_id = json_extract(e.value, '$.scopeId')
 AND r.state = 'live'
${RESOURCE_AUTHORITY_JOINS}WHERE (1 = 1 ${RESOURCE_CURRENT_GUARD}) AND (1 = 1 ${RESOURCE_FAMILY_GUARD})`;
    for (let offset = 0; offset < liveCandidates.length; offset += CONFIRM_BATCH_CHUNK_SIZE) {
      const chunk = liveCandidates.slice(offset, offset + CONFIRM_BATCH_CHUNK_SIZE);
      const { results } = await this.db.prepare(sql)
        .bind(authorityJson, JSON.stringify(chunk), '', proofJson)
        .all<{ resource_id: string }>();
      for (const row of results) allowed.add(row.resource_id);
    }
    return allowed;
  }
}
