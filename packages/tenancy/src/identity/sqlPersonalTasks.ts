import { IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import { ROOT_SOURCE_POLICY_GUARD, rootSourceGuardValues } from './sqlSourcePolicies';
import type { IRootSourcePolicySeal } from './sqlSourcePolicies';
import type { TPersonalSqlIo } from './sqlPersonalMemory';

/** Root's verified session and routed cabinet source; no module/body identity arguments. */
export interface IPersonalTaskSeedActor {
  readonly personId: string;
  readonly sessionId: string;
  readonly expiresAtMs: number;
  readonly sourcePolicy: IRootSourcePolicySeal;
}
const now = 'CAST(unixepoch(\'subsec\') * 1000 AS INTEGER)';
const guard = `EXISTS (SELECT 1 FROM identity_sessions s WHERE s.id=? AND s.person_id=? AND s.kind='session'
  AND s.grant_id IS NULL AND s.revoked_at IS NULL AND s.expires_at*1000>${now}) AND ?>${now} AND ${ROOT_SOURCE_POLICY_GUARD}`;

/** Called only by Root's typed create operation. Existing/consumed tasks are never overwritten. */
export class SqlPersonalTaskSeeds {
  constructor(private readonly db: ISqlDatabase, private readonly actor: IPersonalTaskSeedActor, private readonly io: TPersonalSqlIo) {}

  async leave(projectId: string, creationOperationId: string, payload: Readonly<Record<string, unknown>>): Promise<void> {
    if (!/^[A-Za-z0-9_.-]{1,200}$/.test(projectId) || !/^[A-Za-z0-9-]{16,128}$/.test(creationOperationId)
      || payload.by !== this.actor.personId || typeof payload.task !== 'string' || !payload.task.trim() || payload.task.length > 40_000) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const json = JSON.stringify(payload);
    const values = [this.actor.sessionId, this.actor.personId, this.actor.expiresAtMs, ...rootSourceGuardValues('platform', this.actor.sourcePolicy)];
    try {
      // The same original session/deadline and current source seal are checked at the SQL write.
      await this.io(() => this.db.prepare(`INSERT INTO personal_memory_tasks(project_id,person_id,task_id,payload_json,consumed_operation)
        SELECT ?,?,?,?,NULL WHERE ${guard} AND EXISTS (SELECT 1 FROM projects WHERE id=? AND status='active')
        ON CONFLICT(project_id,person_id,task_id) DO NOTHING`)
        .bind(projectId, this.actor.personId, creationOperationId, json, ...values, projectId).run());
      const row = await this.io(() => this.db.prepare(`SELECT payload_json FROM personal_memory_tasks WHERE project_id=? AND person_id=? AND task_id=? AND ${guard}`)
        .bind(projectId, this.actor.personId, creationOperationId, ...values).first<{ payload_json: string }>());
      if (!row) throw new IdentityError('FORBIDDEN');
      if (row.payload_json !== json) throw new IdentityError('INVALID_REQUEST');
    } catch (error) {
      // An ambiguous committed INSERT is never automatically retried. Root's creation receipt
      // retains the same operation ID for an explicit identical recovery attempt.
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
