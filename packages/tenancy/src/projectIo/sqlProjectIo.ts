import { AccessPassPolicy, IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { ISqlDatabase, ISqlStatement } from '../sql';
import { projectIoGuard } from './guardSql';
import type { IProjectIoCheck, IProjectIoOperation, IProjectIoLease, TReadProjectIo } from './model';

const digest = (value: string): boolean => /^[a-f0-9]{64}$/.test(value);
const policyOf = (check: Pick<IProjectIoCheck, 'sourcePolicy'>): string | null => check.sourcePolicy
  ? JSON.stringify([check.sourcePolicy.slot, check.sourcePolicy.deploymentId, check.sourcePolicy.revision, check.sourcePolicy.pinId]) : null;

/** A project operation never invents a resource row or changes a signed proof's shape. */
export class SqlProjectIo {
  private readonly handles = new WeakMap<object, IProjectIoOperation>();

  constructor(private readonly db: ISqlDatabase, private readonly read: TReadProjectIo, private readonly now: () => number = Date.now) {}

  private async fresh(operation: IProjectIoOperation): Promise<IProjectIoCheck> {
    const check = await this.read();
    ProjectCataloguePolicy.witness(check.catalogue);
    if (JSON.stringify(check.proof) !== JSON.stringify(operation.originalProof)
      || check.catalogue.sourceKey !== operation.target.sourceKey || check.catalogue.sourceGeneration !== operation.target.sourceGeneration
      || policyOf(check) !== policyOf(operation)) throw new IdentityError('FORBIDDEN');
    this.lease(check).checkpoint();
    return check;
  }

  private lease(check: IProjectIoCheck): IProjectIoLease {
    const deadlineMs = Math.min(check.proof.expiresAt * 1000, check.sourceDeadlineMs,
      check.cacheable ? check.decisionDeadlineMs : Number.MAX_SAFE_INTEGER);
    const checkpoint = () => {
      const at = this.now();
      if (!Number.isSafeInteger(at) || at < check.checkedAtMs || at >= deadlineMs) throw new IdentityError('FORBIDDEN');
    };
    checkpoint(); return { deadlineMs, checkpoint };
  }

  /** All inputs are private Root data, derived after actual credential and current verification. */
  async open(operation: IProjectIoOperation): Promise<object> {
    if (![operation.id, operation.nonce, operation.target.projectId, operation.target.name].every((one) => AccessPassPolicy.text(one, 512))
      || !/^[A-Za-z0-9_-]{43}$/.test(operation.capability) || !digest(operation.payloadDigest) || !digest(operation.credentialKey) || !digest(operation.target.providerGeneration)
      || !['code.edit', 'code.release', 'services.manage', 'services.defaults'].includes(operation.permission)) throw new IdentityError('INVALID_REQUEST');
    const capabilityHash = await ProjectCataloguePolicy.hash(operation.capability);
    const check = await this.fresh(operation), guard = projectIoGuard(check, operation.target.projectId);
    try {
      const result = await this.db.prepare(`${guard.cte}INSERT INTO project_io_operations
(operation_id,nonce,capability_hash,project_id,target_name,permission,source_key,source_generation,provider_generation,payload_digest,credential_key,original_proof,source_policy,credential_end_ms,state,created_at_ms)
SELECT ?,?,?,p.id,?,?,?,?,?,?,?,?,?,?,'active',t.now_ms ${guard.select.slice('SELECT p.id '.length)}
AND NOT EXISTS (SELECT 1 FROM project_io_operations other WHERE other.project_id = p.id AND other.target_name = ? AND other.state = 'uncertain')
ON CONFLICT(operation_id) DO NOTHING`)
        .bind(...guard.values.slice(0, 4), operation.id, operation.nonce, capabilityHash, operation.target.name, operation.permission,
          operation.target.sourceKey, operation.target.sourceGeneration, operation.target.providerGeneration, operation.payloadDigest,
          operation.credentialKey, JSON.stringify(operation.originalProof), policyOf(operation), operation.originalProof.expiresAt * 1000,
          ...guard.values.slice(4), operation.target.name).run();
      if (result.meta.changes !== 1) throw new IdentityError('FORBIDDEN');
      const handle = Object.freeze({}); this.handles.set(handle, operation); return handle;
    } catch (error) {
      // Unknown commit is not retried or reopened under a second operation ID by this executor.
      await this.uncertain(operation);
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  private async uncertain(operation: IProjectIoOperation): Promise<void> {
    try {
      await this.db.batch([
        this.db.prepare('UPDATE project_io_operations SET state = \'uncertain\' WHERE operation_id = ? AND nonce = ? AND state = \'active\'').bind(operation.id, operation.nonce),
        this.db.prepare('UPDATE project_io_steps SET state = \'uncertain\' WHERE operation_id = ? AND state = \'claimed\'').bind(operation.id),
      ]);
    } catch {
      // safe: a possibly committed claim remains consumed even when its uncertainty update is lost
    }
  }

  /** A native Fetcher holds the secret in private props. SQL records/nonces alone cannot recreate it. */
  async resume(operation: IProjectIoOperation): Promise<object> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(operation.capability)) throw new IdentityError('INVALID_PASS');
    const capabilityHash = await ProjectCataloguePolicy.hash(operation.capability);
    const row = await this.db.prepare('SELECT state FROM project_io_operations WHERE operation_id = ? AND nonce = ? AND capability_hash = ? AND credential_key = ? AND original_proof = ?')
      .bind(operation.id, operation.nonce, capabilityHash, operation.credentialKey, JSON.stringify(operation.originalProof)).first<{ state: string }>();
    if (!row || row.state === 'completed') throw new IdentityError('INVALID_PASS');
    if (row.state !== 'active') throw new IdentityError('IDENTITY_UNAVAILABLE');
    const handle = Object.freeze({}); this.handles.set(handle, operation); return handle;
  }

  /** A read has no mutation ledger, but each actual physical request needs its own fresh SQL fence. */
  async confirm(operation: IProjectIoOperation): Promise<IProjectIoLease> {
    const check = await this.fresh(operation), guard = projectIoGuard(check, operation.target.projectId);
    try {
      const row = await this.db.prepare(`${guard.cte}${guard.select}`).bind(...guard.values).first<{ id: string }>();
      if (row?.id !== operation.target.projectId) throw new IdentityError('FORBIDDEN');
      return this.lease(check);
    } catch (error) {
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  private claim(params: {
    readonly operation: IProjectIoOperation;
    readonly stepId: string;
    readonly requestDigest: string;
    readonly nonce: string;
    readonly capabilityHash: string;
    readonly guard: ReturnType<typeof projectIoGuard>;
  }): ISqlStatement {
    const { operation, stepId, requestDigest, nonce, capabilityHash, guard } = params;
    return this.db.prepare(`${guard.cte}INSERT INTO project_io_steps(operation_id,step_id,nonce,request_digest,state,started_at_ms)
SELECT ?,?,?,?,'claimed',t.now_ms ${guard.select.slice('SELECT p.id '.length)}
AND EXISTS (SELECT 1 FROM project_io_operations o WHERE o.operation_id = ? AND o.nonce = ? AND o.project_id = p.id
  AND o.state = 'active' AND o.capability_hash = ? AND o.credential_key = ? AND o.original_proof = ? AND o.credential_end_ms > t.now_ms
  AND o.source_key = c.source_key AND o.source_generation = c.source_generation AND o.provider_generation = ?
  AND o.source_policy IS ?)
AND NOT EXISTS (SELECT 1 FROM project_io_steps previous WHERE previous.operation_id = ? AND (previous.step_id = ? OR previous.state IN ('claimed','uncertain')))
AND NOT EXISTS (SELECT 1 FROM project_io_operations other WHERE other.project_id = p.id AND other.target_name = ? AND other.state = 'uncertain')
ON CONFLICT(operation_id,step_id) DO NOTHING`)
      .bind(...guard.values.slice(0, 4), operation.id, stepId, nonce, requestDigest, ...guard.values.slice(4), operation.id, operation.nonce,
        capabilityHash, operation.credentialKey, JSON.stringify(operation.originalProof), operation.target.providerGeneration, policyOf(operation),
        operation.id, stepId, operation.target.name);
  }

  /** Prepare/sign/hash before calling this. One callback starts exactly one physical primitive. */
  async step<T>(
    ...args: [
      handle: object,
      stepId: string,
      requestDigest: string,
      send: (checkpoint: () => void, deadlineMs: number) => Promise<{ readonly confirmed: true; readonly status: number; readonly value: T }>,
    ]
  ): Promise<T> {
    const [handle, stepId, requestDigest, send] = args;
    const operation = this.handles.get(handle);
    if (!operation) throw new IdentityError('INVALID_PASS');
    if (!AccessPassPolicy.text(stepId, 128) || !digest(requestDigest)) throw new IdentityError('INVALID_REQUEST');
    const nonce = crypto.randomUUID(), capabilityHash = await ProjectCataloguePolicy.hash(operation.capability);
    try {
      const check = await this.fresh(operation), guard = projectIoGuard(check, operation.target.projectId);
      const result = await this.claim({ operation, stepId, requestDigest, nonce, capabilityHash, guard }).run();
      if (result.meta.changes !== 1) throw new IdentityError('FORBIDDEN');
      const lease = this.lease(check);
      const answer = await send(lease.checkpoint, lease.deadlineMs);
      if (!answer || answer.confirmed !== true || !Number.isSafeInteger(answer.status) || answer.status < 100 || answer.status > 599) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const written = await this.db.prepare('UPDATE project_io_steps SET state = \'confirmed\', result_status = ? WHERE operation_id = ? AND step_id = ? AND nonce = ? AND state = \'claimed\'')
        .bind(answer.status, operation.id, stepId, nonce).run();
      if (written.meta.changes !== 1) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return answer.value;
    } catch (error) {
      this.handles.delete(handle); await this.uncertain(operation);
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  /** Root-only prepared domain statements. Claim, full authority fences and mutation share SQL. */
  async commit(
    ...args: [handle: object, stepId: string, requestDigest: string, statements: () => readonly ISqlStatement[]]
  ): Promise<void> {
    const [handle, stepId, requestDigest, statements] = args;
    const operation = this.handles.get(handle);
    if (!operation) throw new IdentityError('INVALID_PASS');
    if (!AccessPassPolicy.text(stepId, 128) || !digest(requestDigest)) throw new IdentityError('INVALID_REQUEST');
    const nonce = crypto.randomUUID(), capabilityHash = await ProjectCataloguePolicy.hash(operation.capability);
    try {
      const check = await this.fresh(operation), guard = projectIoGuard(check, operation.target.projectId);
      const mutations = statements();
      if (!mutations.length || mutations.length > 8) throw new IdentityError('INVALID_REQUEST');
      const result = await this.db.batch([
        this.claim({ operation, stepId, requestDigest, nonce, capabilityHash, guard }),
        this.db.prepare('INSERT INTO project_io_assert(required) SELECT NULL WHERE changes()<>1'),
        ...mutations,
        this.db.prepare('UPDATE project_io_steps SET state=\'confirmed\',result_status=204 WHERE operation_id=? AND step_id=? AND nonce=? AND state=\'claimed\'')
          .bind(operation.id, stepId, nonce),
        this.db.prepare('INSERT INTO project_io_assert(required) SELECT NULL WHERE changes()<>1'),
      ]);
      if (result[0].meta.changes !== 1) throw new IdentityError('FORBIDDEN');
      this.lease(check).checkpoint();
    } catch (error) {
      this.handles.delete(handle); await this.uncertain(operation);
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  /** A confirmed-I/O receipt does not authorize any additional external write. */
  async finish(handle: object): Promise<void> {
    const operation = this.handles.get(handle); this.handles.delete(handle);
    if (!operation) throw new IdentityError('INVALID_PASS');
    const capabilityHash = await ProjectCataloguePolicy.hash(operation.capability);
    try {
      const result = await this.db.prepare('UPDATE project_io_operations SET state = \'completed\' WHERE operation_id = ? AND nonce = ? AND capability_hash = ? AND state = \'active\' '
        + 'AND NOT EXISTS (SELECT 1 FROM project_io_steps WHERE operation_id = ? AND state <> \'confirmed\')')
        .bind(operation.id, operation.nonce, capabilityHash, operation.id).run();
      if (result.meta.changes !== 1) throw new IdentityError('IDENTITY_UNAVAILABLE');
    } catch (error) {
      await this.uncertain(operation); throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
