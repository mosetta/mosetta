import { AccessPassPolicy, IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import { ResourceReservationAuthority } from './authority';
import { SqlResourceOwnership } from './sqlOwnership';
import { RESOURCE_RESERVE_SQL } from './reserveSql';
import type { IResourceAuthorityCheck, IResourceMutation, IResourceMutationIntent, TResourceReserveResult } from './model';

interface IMutationRow {
  operation_id: string; nonce: string; intent_json: string; authority_json: string; state: IResourceMutation['state'];
  credential_key: string; created_at_ms: number; result_json: string | null; recovery_evidence: string | null;
}

/** INTERNAL trusted primitive. It neither verifies JWTs nor atomically owns the external operation catalogue. */
export class SqlResourceReservations {
  constructor(private readonly db: ISqlDatabase, private readonly authority: ResourceReservationAuthority) {}

  static copyIntent(input: IResourceMutationIntent): IResourceMutationIntent {
    if (!input || Object.keys(input).some((key) => !['operationId', 'projectId', 'resourceId', 'incarnation', 'accessVersion', 'operation', 'payloadDigest', 'recovery', 'move'].includes(key))
      || ![input.operationId, input.projectId, input.resourceId, input.incarnation].every((text) => AccessPassPolicy.text(text, 512))
      || !Number.isSafeInteger(input.accessVersion) || input.accessVersion < 1
      || !['save', 'publish', 'delete', 'move', 'metadata'].includes(input.operation) || !/^[a-f0-9]{64}$/.test(input.payloadDigest)
      || !input.recovery || Object.keys(input.recovery).length !== 1
      || !(typeof input.recovery.payload === 'string' && input.recovery.payload.length > 0 && input.recovery.payload.length <= 1_048_576 || AccessPassPolicy.text(input.recovery.stagingRef, 2048))
      || (input.operation === 'move' ? !input.move || Object.keys(input.move).length !== 2
        || !AccessPassPolicy.text(input.move.lookupKey, 512) || !AccessPassPolicy.text(input.move.scopeId, 512) : input.move !== undefined)) throw new IdentityError('INVALID_REQUEST');
    return { operationId: input.operationId, projectId: input.projectId, resourceId: input.resourceId, incarnation: input.incarnation,
      accessVersion: input.accessVersion, operation: input.operation, payloadDigest: input.payloadDigest,
      recovery: input.recovery.payload === undefined ? { stagingRef: input.recovery.stagingRef } : { payload: input.recovery.payload },
      ...(input.move ? { move: { lookupKey: input.move.lookupKey, scopeId: input.move.scopeId } } : {}) };
  }

  private static credential(check: IResourceAuthorityCheck): string {
    return JSON.stringify(check.proof);
  }

  async inspect(operationId: string): Promise<IResourceMutation | null> {
    const row = await this.db.prepare('SELECT * FROM resource_mutations WHERE operation_id = ?').bind(operationId).first<IMutationRow>();
    return row ? { operationId: row.operation_id, nonce: row.nonce, intent: JSON.parse(row.intent_json) as IResourceMutationIntent,
      authority: JSON.parse(row.authority_json) as IResourceAuthorityCheck, state: row.state, createdAtMs: row.created_at_ms,
      result: row.result_json === null ? null : JSON.parse(row.result_json) as { applied: boolean }, recoveryEvidence: row.recovery_evidence } : null;
  }

  async reserve(input: IResourceMutationIntent): Promise<TResourceReserveResult> {
    const intent = SqlResourceReservations.copyIntent(input);
    const ownership = await new SqlResourceOwnership(this.db).read(intent.projectId, intent.resourceId);
    if (!ownership || ownership.state !== 'live') return { ok: false, code: 'CONFLICT' };
    const challenge = { intent, ownership };
    // The adapter closes over the original credential. No current/proof argument comes from input.
    const handle = await this.authority.prepare(challenge);
    const check = this.authority.consume(handle, challenge);
    const nonce = crypto.randomUUID();
    const credential = SqlResourceReservations.credential(check);
    try {
      const result = await this.db.batch([
        this.db.prepare(RESOURCE_RESERVE_SQL).bind(JSON.stringify(check), JSON.stringify(intent), nonce, credential),
        this.db.prepare('UPDATE resource_ownership SET active_operation_id = ? WHERE project_id = ? AND resource_id = ? '
          + 'AND active_operation_id IS NULL AND EXISTS (SELECT 1 FROM resource_mutations WHERE operation_id = ? AND nonce = ? AND state = \'reserved\')')
          .bind(intent.operationId, intent.projectId, intent.resourceId, intent.operationId, nonce),
        this.db.prepare('INSERT INTO resource_projection_locks (project_id, operation_id) '
          + 'SELECT project_id, operation_id FROM resource_mutations WHERE operation_id = ? AND nonce = ? AND projection = 1 AND state = \'reserved\'')
          .bind(intent.operationId, nonce),
        this.db.prepare('INSERT INTO resource_lookup_locks (project_id, kind, lookup_key, operation_id) '
          + 'SELECT m.project_id, r.kind, json_extract(m.intent_json, \'$.move.lookupKey\'), m.operation_id FROM resource_mutations m '
          + 'JOIN resource_ownership r ON r.project_id = m.project_id AND r.resource_id = m.resource_id '
          + 'WHERE m.operation_id = ? AND m.nonce = ? AND m.operation = \'move\' AND m.state = \'reserved\'').bind(intent.operationId, nonce),
      ]);
      const mutation = await this.inspect(intent.operationId);
      if (result[0].meta.changes !== 1 || !mutation || JSON.stringify(mutation.intent) !== JSON.stringify(intent) || SqlResourceReservations.credential(mutation.authority) !== credential) return { ok: false, code: 'CONFLICT' };
      return { ok: true, mutation, repeated: mutation.nonce !== nonce };
    } catch {
      // Even a lost COMMIT reply is not permission to start another intent. Caller must inspect this op-id.
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  /** No timer, request cancellation or ordinary retry calls this an unlock. */
  async markUncertain(operationId: string, nonce: string): Promise<boolean> {
    const result = await this.db.prepare('UPDATE resource_mutations SET state = \'uncertain\' WHERE operation_id = ? AND nonce = ? AND state = \'reserved\' '
      + 'AND EXISTS (SELECT 1 FROM resource_ownership r WHERE r.active_operation_id = resource_mutations.operation_id)')
      .bind(operationId, nonce).run();
    return result.meta.changes === 1;
  }

  /** Trusted executor only; confirms that the immutable R2 intent completed and no old I/O remains. */
  complete(operationId: string, nonce: string): Promise<boolean> {
    return this.settle(operationId, nonce, 'reserved', true, null);
  }

  /** Explicit trusted recovery only. Evidence must establish that the old external I/O is quiescent. */
  recover(operationId: string, nonce: string, applied: boolean, evidence: string): Promise<boolean> {
    if (typeof applied !== 'boolean' || !AccessPassPolicy.text(evidence, 2048)) throw new IdentityError('INVALID_REQUEST');
    return this.settle(operationId, nonce, 'uncertain', applied, evidence);
  }

  private async settle(operationId: string, nonce: string, from: 'reserved' | 'uncertain', applied: boolean, evidence: string | null): Promise<boolean> {
    const state = applied ? 'completed' : 'cancelled';
    const flag = applied ? 1 : 0;
    const gate = 'EXISTS (SELECT 1 FROM resource_mutations m WHERE m.operation_id = ? AND m.nonce = ? AND m.state = ?)';
    try {
      const result = await this.db.batch([
        this.db.prepare('UPDATE resource_mutations SET state = ?, result_json = ?, recovery_evidence = ? '
          + 'WHERE operation_id = ? AND nonce = ? AND state = ? AND EXISTS (SELECT 1 FROM resource_ownership r '
          + 'WHERE r.project_id = resource_mutations.project_id AND r.resource_id = resource_mutations.resource_id '
          + 'AND r.incarnation = resource_mutations.incarnation AND r.access_version = resource_mutations.access_version '
          + 'AND r.state = \'live\' AND r.active_operation_id = resource_mutations.operation_id) '
          + 'AND (projection = 0 OR EXISTS (SELECT 1 FROM resource_projection_locks l WHERE l.operation_id = resource_mutations.operation_id)) '
          + 'AND (? = 1 OR NOT EXISTS (SELECT 1 FROM resource_initializations x WHERE x.operation_id = resource_mutations.operation_id AND x.state = \'pending\'))')
          .bind(state, JSON.stringify({ applied }), evidence, operationId, nonce, from, flag),
        this.db.prepare('UPDATE resource_ownership SET '
          + 'lookup_key = CASE WHEN ? AND (SELECT operation FROM resource_mutations WHERE operation_id = ?) = \'move\' THEN (SELECT json_extract(intent_json, \'$.move.lookupKey\') FROM resource_mutations WHERE operation_id = ?) ELSE lookup_key END, '
          + 'scope_id = CASE WHEN ? AND (SELECT operation FROM resource_mutations WHERE operation_id = ?) = \'delete\' THEN NULL WHEN ? AND (SELECT operation FROM resource_mutations WHERE operation_id = ?) = \'move\' THEN (SELECT json_extract(intent_json, \'$.move.scopeId\') FROM resource_mutations WHERE operation_id = ?) ELSE scope_id END, '
          + 'access_version = access_version + CASE WHEN ? AND (SELECT operation FROM resource_mutations WHERE operation_id = ?) IN (\'move\', \'delete\') THEN 1 ELSE 0 END, '
          + 'state = CASE WHEN ? AND (SELECT operation FROM resource_mutations WHERE operation_id = ?) = \'delete\' THEN \'tombstone\' ELSE state END, active_operation_id = NULL '
          + `WHERE active_operation_id = ? AND ${gate}`)
          .bind(flag, operationId, operationId, flag, operationId, flag, operationId, operationId,
            flag, operationId, flag, operationId, operationId, operationId, nonce, state),
        this.db.prepare(`DELETE FROM resource_projection_locks WHERE operation_id = ? AND ${gate}`).bind(operationId, operationId, nonce, state),
        this.db.prepare(`DELETE FROM resource_lookup_locks WHERE operation_id = ? AND ${gate}`).bind(operationId, operationId, nonce, state),
        this.db.prepare(`UPDATE resource_initializations SET state = 'committed' WHERE operation_id = ? AND state = 'pending' AND ${gate} AND ? = 1`).bind(operationId, operationId, nonce, state, flag),
        ...(from === 'uncertain'
          ? [this.db.prepare(`UPDATE resource_execution SET state = 'finished' WHERE operation_id = ? AND state <> 'finished' AND ${gate}`).bind(operationId, operationId, nonce, state)]
          : []),
      ]);
      return result[0].meta.changes === 1;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
