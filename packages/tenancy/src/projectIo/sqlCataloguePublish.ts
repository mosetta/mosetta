import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { ISqlDatabase, ISqlStatement } from '../sql';
import type { IProjectIoCheck, IProjectIoLease, IProjectIoOperation, TReadProjectIo } from './model';
import { projectIoGuard } from './guardSql';
import { RESOURCE_SQL_NOW } from '../resources/reserveSql';

interface IPhase { authority_json: string; deadline_ms: number; state: string }
export interface ICataloguePlanHashes { readonly digest: string; readonly public: string; readonly private: string; readonly changedBrands: string[] | null; readonly before: Record<'public' | 'private', string | null> }
type TCatalogueWrite = { readonly side: 'public' | 'private'; readonly hash: string; readonly match: string | null; readonly noneMatch: string | null }
  | { readonly trace: string; readonly hash: string };

/** The only permitted generation change is the next generation recorded by this CAS. */
export class SqlProjectCataloguePublish {
  private readonly db: ISqlDatabase;

  private readonly operation: IProjectIoOperation;

  private readonly read: TReadProjectIo;

  private readonly now: () => number;

  constructor(
    ...args: [db: ISqlDatabase, operation: IProjectIoOperation, read: TReadProjectIo, now?: () => number]
  ) {
    const [db, operation, read, now = Date.now] = args;
    this.db = db;
    this.operation = operation;
    this.read = read;
    this.now = now;
  }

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

  private planStatements(plan: ICataloguePlanHashes): ISqlStatement[] {
    return [
      this.db.prepare(`INSERT INTO project_io_catalogue_plans(operation_id,digest,public_hash,private_hash,public_before,private_before,changed_brands,prepared_at_ms)
SELECT ?,?,?,?,?,?,?,${RESOURCE_SQL_NOW} WHERE EXISTS(SELECT 1 FROM project_io_catalogues c JOIN project_io_operations o USING(operation_id)
 WHERE c.operation_id=? AND c.state='pending' AND o.state='active' AND c.deadline_ms>${RESOURCE_SQL_NOW})
 AND NOT EXISTS(SELECT 1 FROM project_io_steps WHERE operation_id=? AND state<>'confirmed')
ON CONFLICT(operation_id) DO UPDATE SET digest=excluded.digest,public_hash=excluded.public_hash,private_hash=excluded.private_hash,public_before=excluded.public_before,private_before=excluded.private_before,
 prepared_at_ms=excluded.prepared_at_ms,changed_brands=CASE WHEN changed_brands IS NULL OR excluded.changed_brands IS NULL THEN NULL
 ELSE (SELECT json_group_array(value) FROM (SELECT value FROM json_each(changed_brands) UNION SELECT value FROM json_each(excluded.changed_brands))) END`)
        .bind(this.operation.id, plan.digest, plan.public, plan.private, plan.before.public, plan.before.private, plan.changedBrands ? JSON.stringify(plan.changedBrands) : null, this.operation.id, this.operation.id),
      this.db.prepare('INSERT INTO project_io_assert(required) SELECT NULL WHERE changes()<>1'),
      ...(!this.operation.target.name.startsWith('palettes/') ? [this.db.prepare(
        'UPDATE project_resource_catalogues SET checked_at_ms=0,expires_at_ms=1 WHERE operations_hash IS NOT NULL AND project_id<>?').bind(this.operation.target.projectId)] : []),
    ];
  }

  /** Call after artifact uploads and immediately before either root index changes. */
  async begin(plan?: ICataloguePlanHashes): Promise<void> {
    if (this.operation.permission !== 'code.release') throw new IdentityError('FORBIDDEN');
    const planStatements = plan ? this.planStatements(plan) : [];
    if (await this.phase()) {
      if (plan) {
        await this.confirm();
        await this.db.batch(planStatements);
      }
      return;
    }
    const check = await this.read();
    if (JSON.stringify(check.proof) !== JSON.stringify(this.operation.originalProof)
      || check.catalogue.sourceKey !== this.operation.target.sourceKey
      || check.catalogue.sourceGeneration !== this.operation.target.sourceGeneration) throw new IdentityError('FORBIDDEN');
    const deadline = Math.min(check.proof.expiresAt * 1000, check.sourceDeadlineMs,
      check.cacheable ? check.decisionDeadlineMs : Number.MAX_SAFE_INTEGER);
    this.lease(check, deadline).checkpoint();
    const guard = projectIoGuard(check, this.operation.target.projectId), secret = await this.secret();
    const brand = this.operation.target.name.startsWith('palettes/') ? this.operation.target.name.slice(9) : null;
    const targetId = this.operation.target.projectId;
    // Palette catalogues own the source generation of the owner and its active attached consumers.
    // Global platform catalogues only own the platform target's generation and invalidate active caches on finish.
    const affected = brand === null ? 'c.project_id=?' : '(c.project_id=? OR c.project_id IN(SELECT project_id FROM palette_attachments WHERE brand=?))';
    const affectedValues = brand === null ? [targetId] : [targetId, brand];
    const busySql = `SELECT 1 AS busy FROM project_io_operations other WHERE other.operation_id<>? AND other.project_id=?
 AND (other.state='uncertain' OR (other.state='active' AND EXISTS(SELECT 1 FROM project_io_steps s WHERE s.operation_id=other.operation_id AND s.state<>'confirmed')))
UNION ALL SELECT 1 FROM service_technical_attempts technical WHERE technical.state<>'completed' AND (technical.consumer_project_id=? OR technical.publisher_project_id=?) LIMIT 1`;
    if (await this.db.prepare(busySql).bind(this.operation.id, targetId, targetId, targetId).first()) throw new IdentityError('IDENTITY_UNAVAILABLE');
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
WHERE p.status='active' AND ${affected}
AND NOT EXISTS(SELECT 1 FROM project_io_catalogue_projects a JOIN project_io_catalogues t USING(operation_id)
 WHERE a.project_id=c.project_id AND t.operation_id<>? AND t.state<>'completed')`)
          .bind(this.operation.id, ...affectedValues, this.operation.id),
        this.db.prepare('INSERT INTO project_io_assert(required) SELECT NULL WHERE NOT EXISTS(SELECT 1 FROM project_io_catalogue_projects WHERE operation_id=? AND project_id=?) '
          + 'OR EXISTS(SELECT 1 FROM project_resource_catalogues c JOIN projects p ON p.id=c.project_id WHERE p.status=\'active\' AND ' + affected + ' AND NOT EXISTS(SELECT 1 FROM project_io_catalogue_projects a WHERE a.operation_id=? AND a.project_id=c.project_id))')
          .bind(this.operation.id, targetId, ...affectedValues, this.operation.id),
        this.db.prepare(`INSERT INTO project_io_assert(required) SELECT NULL WHERE EXISTS(SELECT 1 FROM project_io_operations other WHERE other.project_id=? AND other.operation_id<>? AND (other.state='uncertain' OR (other.state='active' AND EXISTS(SELECT 1 FROM project_io_steps s WHERE s.operation_id=other.operation_id AND s.state<>'confirmed'))))
OR EXISTS(SELECT 1 FROM service_technical_attempts technical WHERE (technical.consumer_project_id=? OR technical.publisher_project_id=?) AND technical.state<>'completed')`)
          .bind(targetId, this.operation.id, targetId, targetId),
        this.db.prepare('UPDATE project_resource_catalogues SET source_generation=source_generation+1 WHERE project_id IN(SELECT project_id FROM project_io_catalogue_projects WHERE operation_id=?)').bind(this.operation.id),
        ...planStatements,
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

  private writeMetadata(id: string, index: TCatalogueWrite): ISqlStatement[] {
    if ('trace' in index) return [this.db.prepare('INSERT INTO project_io_catalogue_traces(operation_id,step_id,trace_key,body_hash) VALUES(?,?,?,?)')
      .bind(this.operation.id, id, index.trace, index.hash)];
    return [
      this.db.prepare('INSERT INTO project_io_catalogue_index_steps(operation_id,step_id,side,body_hash) VALUES(?,?,?,?)')
        .bind(this.operation.id, id, index.side, index.hash),
      this.db.prepare(`INSERT INTO project_io_assert(required) SELECT NULL FROM project_io_catalogue_plans WHERE operation_id=?
 AND (?<>CASE ? WHEN 'public' THEN public_hash ELSE private_hash END
 OR ? IS NOT CASE ? WHEN 'public' THEN public_before ELSE private_before END
 OR ? IS NOT CASE WHEN (CASE ? WHEN 'public' THEN public_before ELSE private_before END) IS NULL THEN '*' ELSE NULL END)`)
        .bind(this.operation.id, index.hash, index.side, index.match, index.side, index.noneMatch, index.side),
    ];
  }

  async step<T>(digest: string, send: (checkpoint: () => void) => Promise<{ confirmed: true; status: number; value: T }>,
    metadata?: TCatalogueWrite): Promise<T> {
    const id = crypto.randomUUID();
    try {
      const { guard, lease } = await this.admission();
      const claim = this.db.prepare(`${guard.cte}INSERT INTO project_io_steps(operation_id,step_id,nonce,request_digest,state,started_at_ms)
SELECT ?,?,?,?,'claimed',t.now_ms ${guard.select.slice('SELECT p.id '.length)}
AND EXISTS(SELECT 1 FROM project_io_catalogues WHERE operation_id=? AND state='pending' AND deadline_ms>t.now_ms)
AND NOT EXISTS(SELECT 1 FROM project_io_catalogue_projects a JOIN project_resource_catalogues c ON c.project_id=a.project_id
 WHERE a.operation_id=? AND (c.source_key IS NOT a.source_key OR c.source_generation<>a.next_generation))`)
        .bind(...guard.values.slice(0, 4), this.operation.id, id, id, digest, ...guard.values.slice(4), this.operation.id, this.operation.id);
      const result = metadata ? (await this.db.batch([claim, ...this.writeMetadata(id, metadata)]))[0] : await claim.run();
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
    const isGlobal = !this.operation.target.name.startsWith('palettes/');
    try {
      await this.db.batch([
        this.db.prepare('UPDATE project_io_catalogues SET state=\'completed\' WHERE operation_id=? AND state=\'pending\' '
          + 'AND EXISTS(SELECT 1 FROM project_io_operations o WHERE o.operation_id=project_io_catalogues.operation_id AND o.nonce=? AND o.capability_hash=? AND o.state=\'active\') '
          + `AND NOT EXISTS(SELECT 1 FROM project_io_catalogue_plans plan WHERE plan.operation_id=project_io_catalogues.operation_id
 AND 2<>(SELECT COUNT(DISTINCT k.side) FROM project_io_catalogue_index_steps k JOIN project_io_steps s USING(operation_id,step_id)
 WHERE k.operation_id=plan.operation_id AND s.state='confirmed' AND s.result_status BETWEEN 200 AND 299
 AND k.body_hash=CASE k.side WHEN 'public' THEN plan.public_hash ELSE plan.private_hash END)) `
          + 'AND NOT EXISTS(SELECT 1 FROM project_io_steps s WHERE s.operation_id=project_io_catalogues.operation_id AND s.state<>\'confirmed\') '
          + 'AND NOT EXISTS(SELECT 1 FROM project_io_catalogue_projects a JOIN project_resource_catalogues c ON c.project_id=a.project_id WHERE a.operation_id=project_io_catalogues.operation_id AND (c.source_key IS NOT a.source_key OR c.source_generation<>a.next_generation))')
          .bind(this.operation.id, this.operation.nonce, secret),
        this.db.prepare('INSERT INTO project_io_assert(required) SELECT NULL WHERE changes()<>1'),
        isGlobal
          ? this.db.prepare('UPDATE project_resource_catalogues SET operations_hash=NULL,operations_json=NULL,checked_at_ms=NULL,expires_at_ms=NULL WHERE project_id IN(SELECT id FROM projects WHERE status=\'active\')')
          : this.db.prepare('UPDATE project_resource_catalogues SET operations_hash=NULL,operations_json=NULL,checked_at_ms=NULL,expires_at_ms=NULL WHERE project_id IN(SELECT project_id FROM project_io_catalogue_projects WHERE operation_id=?)').bind(this.operation.id),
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
    } catch {
      // safe: a lost response never authorizes retry or unlock
    }
  }
}
