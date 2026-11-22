import { AccessPassPolicy, IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import { ResourceReservationAuthority } from './authority';
import { SqlResourceReservations } from './sqlReservations';
import { RESOURCE_AUTHORITY_CTE, RESOURCE_AUTHORITY_JOINS, RESOURCE_AUTHORITY_GUARD, RESOURCE_NEW_RESERVE_SQL } from './reserveSql';
import type { IResourceMutationIntent, IResourceSeed, TResourceReserveResult } from './model';

/** Root allocation only. Seed, reservation, ownership lock and initialization audit share one transaction. */
export class SqlResourceInitializations {
  constructor(private readonly db: ISqlDatabase, private readonly authority: ResourceReservationAuthority) {}

  async reserveNew(seed: IResourceSeed, input: IResourceMutationIntent): Promise<TResourceReserveResult> {
    const intent = SqlResourceReservations.copyIntent(input);
    if (!seed || intent.operation !== 'save' || intent.accessVersion !== 1 || seed.accessVersion !== 1
      || seed.projectId !== intent.projectId || seed.resourceId !== intent.resourceId || seed.incarnation !== intent.incarnation
      || ![seed.kind, seed.lookupKey, seed.scopeId].every((one) => AccessPassPolicy.text(one, 512))) throw new IdentityError('INVALID_REQUEST');
    const challenge = { intent, ownership: { ...seed, state: 'live' as const, activeOperationId: null } };
    const check = this.authority.consume(await this.authority.prepare(challenge), challenge);
    const nonce = crypto.randomUUID();
    const bindings = [JSON.stringify(check), JSON.stringify(intent), nonce, JSON.stringify(check.proof)];
    try {
      await this.db.batch([
        this.db.prepare(`${RESOURCE_AUTHORITY_CTE}, creation AS (
SELECT json_extract(value, '$.projectId') AS project_id, json_extract(value, '$.resourceId') AS resource_id,
 json_extract(value, '$.kind') AS kind, json_extract(value, '$.lookupKey') AS lookup_key,
 json_extract(value, '$.incarnation') AS incarnation, json_extract(value, '$.scopeId') AS scope_id,
 1 AS access_version, 'live' AS state, NULL AS active_operation_id FROM json_each(json_array(json(?)))
)
INSERT INTO resource_ownership (project_id,resource_id,kind,lookup_key,incarnation,scope_id,access_version,state)
SELECT r.project_id,r.resource_id,r.kind,r.lookup_key,r.incarnation,r.scope_id,r.access_version,r.state
FROM input i, clock t, creation r ${RESOURCE_AUTHORITY_JOINS}${RESOURCE_AUTHORITY_GUARD}`)
          .bind(...bindings, JSON.stringify(seed)),
        // changes() must be the immediately preceding guarded allocation's own row count.
        this.db.prepare(RESOURCE_NEW_RESERVE_SQL).bind(...bindings),
        this.db.prepare('UPDATE resource_ownership SET active_operation_id = ? WHERE project_id = ? AND resource_id = ? '
          + 'AND EXISTS (SELECT 1 FROM resource_mutations WHERE operation_id = ? AND nonce = ?)').bind(intent.operationId, intent.projectId, intent.resourceId, intent.operationId, nonce),
        this.db.prepare('INSERT INTO resource_initializations (project_id,resource_id,operation_id,state) '
          + 'SELECT project_id,resource_id,operation_id,\'pending\' FROM resource_mutations WHERE operation_id = ? AND nonce = ?').bind(intent.operationId, nonce),
        // A deadline/CAS loss between allocation and reserve must abort, never commit a partial live row.
        this.db.prepare('INSERT INTO resource_projection_locks (project_id, operation_id) SELECT NULL, NULL WHERE NOT EXISTS '
          + '(SELECT 1 FROM resource_mutations m JOIN resource_initializations x ON x.operation_id = m.operation_id '
          + 'JOIN resource_ownership r ON r.project_id = m.project_id AND r.resource_id = m.resource_id '
          + 'WHERE m.operation_id = ? AND m.nonce = ? AND r.active_operation_id = m.operation_id)').bind(intent.operationId, nonce),
      ]);
      const mutation = await new SqlResourceReservations(this.db, this.authority).inspect(intent.operationId);
      if (!mutation || mutation.nonce !== nonce) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return { ok: true, mutation, repeated: false };
    } catch {
      // Unknown COMMIT is not retried. A committed row remains reserved for private inspection.
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  /** Definite planning refusal only: all read claims completed and no sealed/mutating plan ever existed. */
  async abortBeforeWrites(operationId: string, nonce: string): Promise<boolean> {
    const gate = 'EXISTS (SELECT 1 FROM resource_mutations WHERE operation_id = ? AND nonce = ? AND state = \'cancelled\')';
    try {
      const result = await this.db.batch([
        this.db.prepare('UPDATE resource_mutations SET state = \'cancelled\', result_json = \'{"applied":false}\', recovery_evidence = \'Planning refused before a sealed content plan; all read claims confirmed\' '
          + 'WHERE operation_id = ? AND nonce = ? AND state = \'uncertain\' '
          + 'AND EXISTS (SELECT 1 FROM resource_initializations x WHERE x.operation_id = resource_mutations.operation_id AND x.state = \'pending\') '
          + 'AND NOT EXISTS (SELECT 1 FROM resource_content_plans WHERE operation_id = resource_mutations.operation_id) '
          + 'AND NOT EXISTS (SELECT 1 FROM resource_execution_steps WHERE operation_id = resource_mutations.operation_id AND state <> \'completed\')')
          .bind(operationId, nonce),
        this.db.prepare(`UPDATE resource_initializations SET state = 'aborted' WHERE operation_id = ? AND state = 'pending' AND ${gate}`).bind(operationId, operationId, nonce),
        this.db.prepare('UPDATE resource_ownership SET state = \'tombstone\', scope_id = NULL, access_version = access_version + 1, active_operation_id = NULL '
          + `WHERE active_operation_id = ? AND ${gate} AND EXISTS (SELECT 1 FROM resource_initializations x WHERE x.operation_id = ? AND x.state = 'aborted')`)
          .bind(operationId, operationId, nonce, operationId),
        this.db.prepare(`UPDATE resource_execution SET state = 'finished' WHERE operation_id = ? AND state <> 'finished' AND ${gate}`).bind(operationId, operationId, nonce),
      ]);
      return result[0].meta.changes === 1;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
