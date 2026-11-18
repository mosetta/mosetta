import type { ISqlDatabase } from '../sql';
import type { IResourceAuthorityCheck, IResourceOwnership, IResourceSourcePolicy } from './model';
import { SqlResourceOwnership } from './sqlOwnership';
import type { IResourceOwnershipRow } from './sqlOwnership';
import { RESOURCE_AUTHORITY_CTE, RESOURCE_AUTHORITY_FROM, RESOURCE_CURRENT_GUARD, RESOURCE_FAMILY_GUARD } from './reserveSql';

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
 AND r.scope_id = json_extract(i.intent, '$.scopeId') AND r.state = 'live' AND r.active_operation_id IS NULL
${RESOURCE_CURRENT_GUARD}${RESOURCE_FAMILY_GUARD}`).bind(JSON.stringify(authority), JSON.stringify(ownership), '', JSON.stringify(check.proof)).first<{ allowed: number }>();
    return result?.allowed === 1;
  }
}
