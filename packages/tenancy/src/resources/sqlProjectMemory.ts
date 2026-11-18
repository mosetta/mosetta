import { IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import type { IResourceAuthorityCheck, IResourceMutation, IResourceOwnership } from './model';
import { SqlResourceOwnership } from './sqlOwnership';
import { RESOURCE_AUTHORITY_CTE, RESOURCE_AUTHORITY_FROM, RESOURCE_CURRENT_GUARD, RESOURCE_FAMILY_GUARD, RESOURCE_SQL_NOW } from './reserveSql';
import { ROOT_SOURCE_POLICY_GUARD, rootSourceGuardValues } from '../identity/sqlSourcePolicies';
import type { IRootSourcePolicySeal } from '../identity/sqlSourcePolicies';

export const PROJECT_MEMORY_KINDS = { notes: 'project-notes', resource: 'project-resource', journal: 'project-journal' } as const;
export interface IProjectMemorySqlCheck extends IResourceAuthorityCheck { readonly sourcePolicy: IRootSourcePolicySeal & { readonly slot: 'content' | 'platform' } }
const tuple = `r.project_id = json_extract(i.intent, '$.projectId') AND r.resource_id = json_extract(i.intent, '$.resourceId')
 AND r.incarnation = json_extract(i.intent, '$.incarnation') AND r.access_version = json_extract(i.intent, '$.accessVersion')
 AND r.state = 'live' AND r.kind IN ('project-notes','project-resource','project-journal')`;
// Keep the audited fragments intact, with bounded Boolean depth for native SQLite (limit 100).
const fence = ` AND (1 = 1 ${RESOURCE_CURRENT_GUARD}) AND (1 = 1 ${RESOURCE_FAMILY_GUARD}) AND ${ROOT_SOURCE_POLICY_GUARD}`;
const bindings = (check: IProjectMemorySqlCheck, input: object): unknown[] => [JSON.stringify(check), JSON.stringify(input), '', JSON.stringify(check.proof)];

/** Primary registry only: ownership/scope are never inferred from an internal payload or a legacy name. */
export class SqlProjectMemoryPrimary {
  private readonly ownership: SqlResourceOwnership;

  constructor(private readonly db: ISqlDatabase) {
    this.ownership = new SqlResourceOwnership(db);
  }

  read(projectId: string, resourceId: string): Promise<IResourceOwnership | null> {
    return this.ownership.read(projectId, resourceId);
  }

  lookup(projectId: string, kind: string, lookupKey: string): Promise<IResourceOwnership | null> {
    return this.ownership.lookup(projectId, kind, lookupKey);
  }

  async list(projectId: string, kind: string): Promise<readonly IResourceOwnership[]> {
    const rows = await this.db.prepare('SELECT resource_id FROM resource_ownership WHERE project_id = ? AND kind = ? AND state = \'live\' ORDER BY resource_id').bind(projectId, kind).all<{ resource_id: string }>();
    const result: IResourceOwnership[] = [];
    for (const row of rows.results) {
      const saved = await this.ownership.read(projectId, row.resource_id); if (saved) result.push(saved);
    }
    return result;
  }

  async confirm(ownership: IResourceOwnership, check: IProjectMemorySqlCheck): Promise<boolean> {
    const result = await this.db.prepare(`${RESOURCE_AUTHORITY_CTE}SELECT 1 AS allowed ${RESOURCE_AUTHORITY_FROM}
WHERE ${tuple} AND r.kind = json_extract(i.intent, '$.kind') AND r.lookup_key = json_extract(i.intent, '$.lookupKey')
 AND r.scope_id = json_extract(i.intent, '$.scopeId') AND r.active_operation_id IS NULL ${fence}`)
      .bind(...bindings(check, ownership), ...rootSourceGuardValues(check.sourcePolicy.slot, check.sourcePolicy)).first<{ allowed: number }>();
    return result?.allowed === 1;
  }

  /** Protected PRIMARY ownership change and settlement share the current SQL fence and transaction. */
  complete(operation: IResourceMutation, check: IProjectMemorySqlCheck): Promise<void> {
    return this.settle(operation, check, true);
  }

  cancelBeforeWrite(operation: IResourceMutation, check: IProjectMemorySqlCheck): Promise<void> {
    return this.settle(operation, check, false);
  }

  private async settle(operation: IResourceMutation, check: IProjectMemorySqlCheck, applied: boolean): Promise<void> {
    const { intent } = operation;
    const state = applied ? 'completed' : 'cancelled';
    const transition = applied ? intent.operation : 'save';
    const sourceValues = rootSourceGuardValues(check.sourcePolicy.slot, check.sourcePolicy);
    const guard = `${RESOURCE_AUTHORITY_CTE}SELECT r.resource_id ${RESOURCE_AUTHORITY_FROM}
JOIN resource_mutations m ON m.operation_id = r.active_operation_id
JOIN resource_execution e ON e.operation_id = m.operation_id
WHERE ${tuple} AND r.active_operation_id = json_extract(i.intent, '$.operationId')
 AND m.nonce = ? AND m.intent_json = i.intent AND m.credential_key = i.credential_key AND m.state = ?
 AND e.state = 'finished' AND e.step_count > 0
 ${applied ? '' : 'AND NOT EXISTS (SELECT 1 FROM resource_execution_steps x WHERE x.operation_id = m.operation_id AND x.step_id = \'internal-write\') AND NOT EXISTS (SELECT 1 FROM resource_initializations x WHERE x.operation_id = m.operation_id)'}
 AND NOT EXISTS (SELECT 1 FROM resource_execution_steps x WHERE x.operation_id = m.operation_id AND x.state <> 'completed')
 AND json_extract(m.authority_json, '$.accessRevision') = json_extract(i.authority, '$.accessRevision')
 AND json_extract(m.authority_json, '$.sourceDeadlineMs') > t.now_ms
 AND json_extract(m.authority_json, '$.proof.expiresAt') * 1000 > t.now_ms
 AND (json_extract(m.authority_json, '$.cacheable') = 0 OR json_extract(m.authority_json, '$.decisionDeadlineMs') > t.now_ms)
 ${fence}`;
    const scoped = [...bindings(check, intent), operation.nonce];
    const terminal = 'EXISTS (SELECT 1 FROM resource_mutations WHERE operation_id = ? AND nonce = ? AND state = ?)';
    const result = await this.db.batch([
      this.db.prepare(`UPDATE resource_mutations SET state = ?, result_json = ? WHERE operation_id = ? AND nonce = ? AND state = 'reserved'
 AND resource_id IN (${guard})`).bind(state, JSON.stringify({ applied }), intent.operationId, operation.nonce, ...scoped, 'reserved', ...sourceValues),
      this.db.prepare(`UPDATE resource_ownership SET
 scope_id = CASE WHEN ? = 'delete' THEN NULL WHEN ? = 'move' THEN ? ELSE scope_id END,
 access_version = access_version + CASE WHEN ? IN ('delete','move') THEN 1 ELSE 0 END,
 state = CASE WHEN ? = 'delete' THEN 'tombstone' ELSE state END,
 active_operation_id = NULL
 WHERE project_id = ? AND resource_id = ? AND resource_id IN (${guard})`)
        .bind(transition, transition, intent.move?.scopeId ?? null, transition, transition, intent.projectId, intent.resourceId,
          ...scoped, state, ...sourceValues),
      // Abort the entire transaction when an original deadline/revocation/source CAS loses either write.
      this.db.prepare('INSERT INTO resource_projection_locks(project_id, operation_id) SELECT NULL, NULL WHERE changes() <> 1'),
      this.db.prepare(`UPDATE resource_initializations SET state = 'committed' WHERE operation_id = ? AND state = 'pending' AND ${terminal}`).bind(intent.operationId, intent.operationId, operation.nonce, state),
      this.db.prepare(`DELETE FROM resource_lookup_locks WHERE operation_id = ? AND ${terminal}`).bind(intent.operationId, intent.operationId, operation.nonce, state),
      this.db.prepare(`DELETE FROM resource_projection_locks WHERE operation_id = ? AND ${terminal}`).bind(intent.operationId, intent.operationId, operation.nonce, state),
    ]);
    if (result[0].meta.changes !== 1 || result[1].meta.changes !== 1) throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
}

/** New private INTERNAL schema. Existing app tables/R2 notes and resources.seed are never auto-adopted. */
export const PROJECT_MEMORY_MIGRATIONS = [{ name: '0001_root_project_memory', sql: `
CREATE TABLE root_project_memory_documents (
 resource_id TEXT PRIMARY KEY, incarnation TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('notes','resource','journal')),
 rev INTEGER NOT NULL CHECK(rev >= 1), payload_json TEXT NOT NULL CHECK(json_valid(payload_json))
);
CREATE TABLE root_project_memory_receipts (
 operation_id TEXT PRIMARY KEY, resource_id TEXT NOT NULL, incarnation TEXT NOT NULL,
 command_digest TEXT NOT NULL, action TEXT NOT NULL, rev INTEGER NOT NULL
);
CREATE TABLE root_project_memory_assert(required INTEGER NOT NULL);
` }];
export interface IProjectMemoryIoLease { readonly deadlineMs: number; checkpoint(): void }
/** Root-only callback: call immediately before each primitive, after asynchronous preparation. */
export type TProjectMemoryIoGuard = () => Promise<IProjectMemoryIoLease>;
export interface IProjectMemoryStored { readonly rev: number; readonly payload: unknown }
export interface IProjectMemoryWrite {
  readonly operationId: string; readonly commandDigest: string; readonly resourceId: string; readonly incarnation: string;
  readonly kind: 'notes' | 'resource' | 'journal'; readonly action: 'create' | 'save' | 'delete' | 'move';
  readonly expectedRev: number; readonly payload: unknown;
}

/** Root-only domain adapter, fixed to the actual project's private INTERNAL database. No app SQL port. */
export class SqlProjectMemoryRepository {
  constructor(private readonly db: ISqlDatabase) {}

  async read(resourceId: string, incarnation: string, kind: IProjectMemoryWrite['kind'], guard: TProjectMemoryIoGuard): Promise<IProjectMemoryStored | null> {
    const lease = await guard(); lease.checkpoint();
    const row = await this.db.prepare(`SELECT rev, payload_json FROM root_project_memory_documents WHERE resource_id = ? AND incarnation = ? AND kind = ? AND ? > ${RESOURCE_SQL_NOW}`)
      .bind(resourceId, incarnation, kind, lease.deadlineMs).first<{ rev: number; payload_json: string }>();
    lease.checkpoint();
    return row ? { rev: row.rev, payload: JSON.parse(row.payload_json) as unknown } : null;
  }

  /** Receipt, CAS and the actual protected write are one INTERNAL transaction, with the SQL clock. */
  async apply(input: IProjectMemoryWrite, guard: TProjectMemoryIoGuard): Promise<number> {
    const lease = await guard(); lease.checkpoint();
    const deadlineMs = lease.deadlineMs;
    const rev = input.action === 'create' || input.action === 'save' ? input.expectedRev + 1 : input.expectedRev;
    const eligible = input.action === 'create'
      ? 'NOT EXISTS (SELECT 1 FROM root_project_memory_documents WHERE resource_id = ?)'
      : 'EXISTS (SELECT 1 FROM root_project_memory_documents WHERE resource_id = ? AND incarnation = ? AND kind = ? AND rev = ?)';
    const expected = input.action === 'create' ? [input.resourceId] : [input.resourceId, input.incarnation, input.kind, input.expectedRev];
    const receipt = this.db.prepare(`INSERT INTO root_project_memory_receipts(operation_id,resource_id,incarnation,command_digest,action,rev)
SELECT ?,?,?,?,?,? WHERE ? > ${RESOURCE_SQL_NOW} AND ${eligible}`)
      .bind(input.operationId, input.resourceId, input.incarnation, input.commandDigest, input.action, rev, deadlineMs, ...expected);
    const gate = `EXISTS (SELECT 1 FROM root_project_memory_receipts WHERE operation_id = ? AND command_digest = ?) AND ? > ${RESOURCE_SQL_NOW}`;
    const mutation = input.action === 'delete'
      ? this.db.prepare(`DELETE FROM root_project_memory_documents WHERE resource_id = ? AND incarnation = ? AND kind = ? AND rev = ? AND ${gate}`)
        .bind(input.resourceId, input.incarnation, input.kind, input.expectedRev, input.operationId, input.commandDigest, deadlineMs)
      : input.action === 'create'
        ? this.db.prepare(`INSERT INTO root_project_memory_documents(resource_id,incarnation,kind,rev,payload_json) SELECT ?,?,?,?,? WHERE ${gate}`)
          .bind(input.resourceId, input.incarnation, input.kind, rev, JSON.stringify(input.payload), input.operationId, input.commandDigest, deadlineMs)
        : this.db.prepare(`UPDATE root_project_memory_documents SET rev = ?, payload_json = ? WHERE resource_id = ? AND incarnation = ? AND kind = ? AND rev = ? AND ${gate}`)
          .bind(rev, JSON.stringify(input.payload), input.resourceId, input.incarnation, input.kind, input.expectedRev, input.operationId, input.commandDigest, deadlineMs);
    const results = await this.db.batch([receipt, mutation,
      this.db.prepare('INSERT INTO root_project_memory_assert(required) SELECT NULL WHERE changes() <> 1')]);
    lease.checkpoint();
    if (results[0].meta.changes !== 1 || results[1].meta.changes !== 1) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return rev;
  }
}
