import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import type { IProjectIoCheck, IProjectIoLease, IProjectIoOperation, TReadProjectIo } from './model';
import { projectIoGuard } from './guardSql';

interface IPhase { authority_json: string; deadline_ms: number; state: string }
/** The only permitted generation change is the next generation recorded by this CAS. */
export class SqlProjectCataloguePublish {
  constructor(private readonly db: ISqlDatabase, private readonly operation: IProjectIoOperation,
    private readonly read: TReadProjectIo, private readonly now: () => number = Date.now) {}

  private async secret(): Promise<string> {
    return ProjectCataloguePolicy.hash(this.operation.capability);
  }

  private lease(check: IProjectIoCheck, deadlineMs: number): IProjectIoLease {
    const checkpoint = () => {
      const now = this.now();
      if (!Number.isSafeInteger(now) || now < check.checkedAtMs || now >= deadlineMs) throw new IdentityError('FORBIDDEN');
    };
    checkpoint(); return { deadlineMs, checkpoint };
  }

  private async phase(): Promise<IPhase | null> {
    return this.db.prepare('SELECT t.authority_json,t.deadline_ms,t.state FROM project_io_catalogues t JOIN project_io_operations o USING(operation_id) '
      + 'WHERE t.operation_id=? AND o.nonce=? AND o.capability_hash=? AND o.state=\'active\'')
      .bind(this.operation.id, this.operation.nonce, await this.secret()).first<IPhase>();
  }

  async pending(): Promise<boolean> {
    return (await this.phase()) !== null;
  }

  /** Call only after artifact uploads and immediately before the first permission catalogue PUT. */
  async begin(): Promise<void> {
    if (this.operation.permission !== 'code.release') throw new IdentityError('FORBIDDEN');
    if (await this.phase()) return;
    const check = await this.read();
    if (JSON.stringify(check.proof) !== JSON.stringify(this.operation.originalProof)
      || check.catalogue.sourceKey !== this.operation.target.sourceKey
      || check.catalogue.sourceGeneration !== this.operation.target.sourceGeneration) throw new IdentityError('FORBIDDEN');
    const deadline = Math.min(check.proof.expiresAt * 1000, check.sourceDeadlineMs,
      check.cacheable ? check.decisionDeadlineMs : Number.MAX_SAFE_INTEGER);
    this.lease(check, deadline).checkpoint();
    const guard = projectIoGuard(check, this.operation.target.projectId), secret = await this.secret();
    const brand = this.operation.target.name.startsWith('palettes/') ? this.operation.target.name.slice(9) : null;
    // Non-palette platform catalogues conservatively affect every operator-bound project.
    const affected = brand === null ? '1=1' : '(c.project_id=? OR c.project_id IN(SELECT project_id FROM palette_attachments WHERE brand=?))';
    const affectedValues = brand === null ? [] : [this.operation.target.projectId, brand];
    const busySql = `SELECT 1 AS busy FROM project_io_operations other WHERE other.operation_id<>? AND other.state<>'completed' AND other.project_id IN(SELECT c.project_id FROM project_resource_catalogues c WHERE ${affected})
UNION ALL SELECT 1 FROM resource_mutations mutation WHERE mutation.state IN('reserved','uncertain') AND mutation.project_id IN(SELECT c.project_id FROM project_resource_catalogues c WHERE ${affected})
UNION ALL SELECT 1 FROM project_creations creation WHERE creation.state<>'completed' AND (creation.project_id IN(SELECT c.project_id FROM project_resource_catalogues c WHERE ${affected}) OR creation.template_project_id IN(SELECT c.project_id FROM project_resource_catalogues c WHERE ${affected}))
UNION ALL SELECT 1 FROM service_technical_attempts technical WHERE technical.state<>'completed' AND (technical.consumer_project_id IN(SELECT c.project_id FROM project_resource_catalogues c WHERE ${affected}) OR technical.publisher_project_id IN(SELECT c.project_id FROM project_resource_catalogues c WHERE ${affected})) LIMIT 1`;
    if (await this.db.prepare(busySql).bind(this.operation.id, ...affectedValues, ...affectedValues, ...affectedValues, ...affectedValues, ...affectedValues, ...affectedValues).first()) throw new IdentityError('IDENTITY_UNAVAILABLE');
    try {
      await this.db.batch([
        this.db.prepare(`${guard.cte}INSERT INTO project_io_catalogues(operation_id,brand,authority_json,deadline_ms,state)
SELECT ?,?,?,?,'pending' ${guard.select.slice('SELECT p.id '.length)}
AND EXISTS(SELECT 1 FROM project_io_operations o WHERE o.operation_id=? AND o.nonce=? AND o.capability_hash=? AND o.state='active')
AND NOT EXISTS(SELECT 1 FROM project_io_catalogue_projects a JOIN project_io_catalogues t USING(operation_id) WHERE a.project_id=p.id AND t.state<>'completed')
AND NOT EXISTS(SELECT 1 FROM project_io_steps st WHERE st.operation_id=? AND st.state<>'confirmed')`)
          .bind(...guard.values.slice(0, 4), this.operation.id, brand, JSON.stringify(check), deadline,
            ...guard.values.slice(4), this.operation.id, this.operation.nonce, secret, this.operation.id),
        this.db.prepare('INSERT INTO project_io_assert(required) SELECT NULL WHERE changes()<>1'),
        this.db.prepare(`INSERT INTO project_io_catalogue_projects(operation_id,project_id,source_key,previous_generation,next_generation)
SELECT ?,c.project_id,c.source_key,c.source_generation,c.source_generation+1 FROM project_resource_catalogues c JOIN projects p ON p.id=c.project_id
WHERE ${affected}
AND NOT EXISTS(SELECT 1 FROM project_io_catalogue_projects a JOIN project_io_catalogues t USING(operation_id)
 WHERE a.project_id=c.project_id AND t.operation_id<>? AND t.state<>'completed')`)
          .bind(this.operation.id, ...affectedValues, this.operation.id),
        this.db.prepare('INSERT INTO project_io_assert(required) SELECT NULL WHERE NOT EXISTS(SELECT 1 FROM project_io_catalogue_projects WHERE operation_id=? AND project_id=?) '
          + 'OR EXISTS(SELECT 1 FROM project_resource_catalogues c WHERE ' + affected + ' AND NOT EXISTS(SELECT 1 FROM project_io_catalogue_projects a WHERE a.operation_id=? AND a.project_id=c.project_id))')
          .bind(this.operation.id, this.operation.target.projectId, ...affectedValues, this.operation.id),
        this.db.prepare(`INSERT INTO project_io_assert(required) SELECT NULL WHERE EXISTS(SELECT 1 FROM project_io_operations other JOIN project_io_catalogue_projects a ON a.project_id=other.project_id WHERE a.operation_id=? AND other.operation_id<>? AND other.state<>'completed')
OR EXISTS(SELECT 1 FROM resource_mutations mutation JOIN project_io_catalogue_projects a ON a.project_id=mutation.project_id WHERE a.operation_id=? AND mutation.state IN('reserved','uncertain'))
OR EXISTS(SELECT 1 FROM project_creations creation JOIN project_io_catalogue_projects a ON a.project_id IN(creation.project_id,creation.template_project_id) WHERE a.operation_id=? AND creation.state<>'completed')
OR EXISTS(SELECT 1 FROM service_technical_attempts technical JOIN project_io_catalogue_projects a ON a.project_id IN(technical.consumer_project_id,technical.publisher_project_id) WHERE a.operation_id=? AND technical.state<>'completed')`)
          .bind(this.operation.id, this.operation.id, this.operation.id, this.operation.id, this.operation.id),
        this.db.prepare('UPDATE project_resource_catalogues SET source_generation=source_generation+1 WHERE project_id IN(SELECT project_id FROM project_io_catalogue_projects WHERE operation_id=?)').bind(this.operation.id),
      ]);
      this.lease(check, deadline).checkpoint();
    } catch (error) {
      await this.uncertain(); throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  /** Reads/replans during the short owned catalogue phase do not extend its initial deadline. */
  private async admission(): Promise<{ check: IProjectIoCheck; lease: IProjectIoLease; guard: ReturnType<typeof projectIoGuard> }> {
    const phase = await this.phase();
    if (!phase || phase.state !== 'pending') throw new IdentityError('IDENTITY_UNAVAILABLE');
    const original = JSON.parse(phase.authority_json) as IProjectIoCheck;
    if (JSON.stringify(original.proof) !== JSON.stringify(this.operation.originalProof)) throw new IdentityError('INVALID_PASS');
    const check = { ...original, catalogue: { ...original.catalogue, sourceGeneration: original.catalogue.sourceGeneration + 1 } };
    const guard = projectIoGuard(check, this.operation.target.projectId, this.operation.id);
    return { check, lease: this.lease(check, phase.deadline_ms), guard };
  }

  async confirm(): Promise<IProjectIoLease> {
    const { guard, lease } = await this.admission();
    const row = await this.db.prepare(`${guard.cte}${guard.select}`).bind(...guard.values).first<{ id: string }>();
    if (row?.id !== this.operation.target.projectId) throw new IdentityError('FORBIDDEN');
    lease.checkpoint(); return lease;
  }

  async step<T>(digest: string, send: (checkpoint: () => void) => Promise<{ confirmed: true; status: number; value: T }>): Promise<T> {
    const id = crypto.randomUUID();
    try {
      const { guard, lease } = await this.admission();
      const result = await this.db.prepare(`${guard.cte}INSERT INTO project_io_steps(operation_id,step_id,nonce,request_digest,state,started_at_ms)
SELECT ?,?,?,?,'claimed',t.now_ms ${guard.select.slice('SELECT p.id '.length)}
AND EXISTS(SELECT 1 FROM project_io_catalogues WHERE operation_id=? AND state='pending' AND deadline_ms>t.now_ms)
AND NOT EXISTS(SELECT 1 FROM project_io_catalogue_projects a JOIN project_resource_catalogues c ON c.project_id=a.project_id
 WHERE a.operation_id=? AND (c.source_key IS NOT a.source_key OR c.source_generation<>a.next_generation))`)
        .bind(...guard.values.slice(0, 4), this.operation.id, id, id, digest, ...guard.values.slice(4), this.operation.id, this.operation.id).run();
      if (result.meta.changes !== 1) throw new IdentityError('FORBIDDEN');
      lease.checkpoint(); const answer = await send(lease.checkpoint);
      if (answer.confirmed !== true || !Number.isSafeInteger(answer.status) || answer.status < 100 || answer.status > 599) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const resultWritten = await this.db.prepare('UPDATE project_io_steps SET state=\'confirmed\',result_status=? WHERE operation_id=? AND step_id=? AND state=\'claimed\'')
        .bind(answer.status, this.operation.id, id).run();
      if (resultWritten.meta.changes !== 1) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return answer.value;
    } catch (error) {
      await this.uncertain(); throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  /** Settlement releases the block and invalidates old data; it never sends external I/O. */
  async finish(): Promise<void> {
    const secret = await this.secret();
    try {
      await this.db.batch([
        this.db.prepare('UPDATE project_io_catalogues SET state=\'completed\' WHERE operation_id=? AND state=\'pending\' '
          + 'AND EXISTS(SELECT 1 FROM project_io_operations o WHERE o.operation_id=project_io_catalogues.operation_id AND o.nonce=? AND o.capability_hash=? AND o.state=\'active\') '
          + 'AND NOT EXISTS(SELECT 1 FROM project_io_steps s WHERE s.operation_id=project_io_catalogues.operation_id AND s.state<>\'confirmed\') '
          + 'AND NOT EXISTS(SELECT 1 FROM project_io_catalogue_projects a JOIN project_resource_catalogues c ON c.project_id=a.project_id WHERE a.operation_id=project_io_catalogues.operation_id AND (c.source_key IS NOT a.source_key OR c.source_generation<>a.next_generation))')
          .bind(this.operation.id, this.operation.nonce, secret),
        this.db.prepare('INSERT INTO project_io_assert(required) SELECT NULL WHERE changes()<>1'),
        this.db.prepare('UPDATE project_resource_catalogues SET operations_hash=NULL,operations_json=NULL,checked_at_ms=NULL,expires_at_ms=NULL WHERE project_id IN(SELECT project_id FROM project_io_catalogue_projects WHERE operation_id=?)').bind(this.operation.id),
      ]);
    } catch (error) {
      await this.uncertain(); throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  /** Known module refusal after any catalogue commit cannot release a mixed/partial phase. */
  abandon(): Promise<void> {
    return this.uncertain();
  }

  private async uncertain(): Promise<void> {
    try {
      await this.db.batch([
        this.db.prepare('UPDATE project_io_catalogues SET state=\'uncertain\' WHERE operation_id=? AND state=\'pending\'').bind(this.operation.id),
        this.db.prepare('UPDATE project_io_operations SET state=\'uncertain\' WHERE operation_id=? AND state=\'active\'').bind(this.operation.id),
      ]);
    } catch { /* A lost response never authorizes retry or unlock. */ }
  }
}
