import { AccessPassPolicy, IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import type { IResourceAuthorityCheck, IResourceMutation, IResourceContentPlanSeal, IResourceOwnership } from './model';
import { ResourceReservationAuthority } from './authority';
import { SqlResourceReservations } from './sqlReservations';
import { SqlResourceOwnership } from './sqlOwnership';
import { RESOURCE_AUTHORITY_CTE, RESOURCE_AUTHORITY_FROM, RESOURCE_AUTHORITY_GUARD, RESOURCE_CLOCK_SKEW_MS } from './reserveSql';

export interface ISqlResourceExecutionOptions {
  /**
   * Reuse a claimed, cacheable authority check across steps within its bounded decision/source/proof window.
   * Every SQL step still enforces the full live RESOURCE_AUTHORITY_GUARD and bindingGuard in SQLite.
   */
  readonly reuseClaimedCheck?: boolean;
}

interface IExecution { readonly operation: IResourceMutation; readonly claimNonce: string; ownership: IResourceOwnership | null; check: IResourceAuthorityCheck }
const bindingGuard = ` AND m.operation_id = json_extract(i.intent, '$.operationId') AND m.nonce = ? AND m.state = 'reserved'
 AND r.active_operation_id = m.operation_id AND m.intent_json = i.intent AND m.credential_key = i.credential_key
 AND json_extract(m.authority_json, '$.accessRevision') = json_extract(i.authority, '$.accessRevision')
 AND json_extract(m.authority_json, '$.ceilingDigest') = json_extract(i.authority, '$.ceilingDigest')
 AND json_extract(m.authority_json, '$.catalogue.sourceKey') = c.source_key
 AND json_extract(m.authority_json, '$.catalogue.sourceGeneration') = c.source_generation
 AND json_extract(m.authority_json, '$.catalogue.revision') = c.revision AND json_extract(m.authority_json, '$.catalogue.hash') = c.operations_hash
 AND json_extract(m.authority_json, '$.sourcePolicy') IS json_extract(i.authority, '$.sourcePolicy')
 AND json_extract(m.authority_json, '$.proof.expiresAt') * 1000 > t.now_ms`;
const originalWindowGuard = ` AND json_extract(m.authority_json, '$.sourceDeadlineMs') > t.now_ms
 AND (json_extract(m.authority_json, '$.cacheable') = 0 OR json_extract(m.authority_json, '$.decisionDeadlineMs') > t.now_ms)`;
const joinMutation = 'JOIN resource_mutations m ON m.project_id = r.project_id AND m.resource_id = r.resource_id\n';

/** Private Root executor only. Runtime handles cannot be recovered from an op record or nonce. */
export class SqlResourceExecution {
  private readonly handles = new WeakMap<object, IExecution>();

  private readonly reservations: SqlResourceReservations;

  private readonly reuseClaimedCheck: boolean;

  constructor(private readonly db: ISqlDatabase, private readonly authority: ResourceReservationAuthority, private readonly now: () => number = Date.now, options?: ISqlResourceExecutionOptions) {
    this.reservations = new SqlResourceReservations(db, authority);
    this.reuseClaimedCheck = Boolean(options?.reuseClaimedCheck);
  }

  private validReusable(check: IResourceAuthorityCheck): boolean {
    if (!this.reuseClaimedCheck || !check.cacheable) return false;
    const at = this.now();
    const ttl = check.decisionDeadlineMs - check.checkedAtMs;
    const reuseHorizonMs = Math.min(2_000, Math.floor(ttl / 4));
    return Number.isSafeInteger(at) && at >= 0
      && check.checkedAtMs <= at + RESOURCE_CLOCK_SKEW_MS
      && at - check.checkedAtMs < reuseHorizonMs
      && check.decisionDeadlineMs > at
      && check.sourceDeadlineMs > at
      && check.proof.expiresAt * 1000 > at;
  }

  private async fresh(operation: IResourceMutation, knownOwnership?: IResourceOwnership | null): Promise<{ readonly check: IResourceAuthorityCheck; readonly ownership: IResourceOwnership }> {
    const ownership = knownOwnership ?? await new SqlResourceOwnership(this.db).read(operation.intent.projectId, operation.intent.resourceId);
    if (!ownership || ownership.state !== 'live') throw new IdentityError('FORBIDDEN');
    const challenge = { intent: operation.intent, ownership };
    return { check: this.authority.consume(await this.authority.prepare(challenge), challenge), ownership };
  }

  private async checkForStep(held: IExecution): Promise<IResourceAuthorityCheck> {
    if (this.validReusable(held.check)) return held.check;
    const { check, ownership } = await this.fresh(held.operation, this.reuseClaimedCheck ? held.ownership : null);
    held.ownership = ownership;
    held.check = check;
    return check;
  }

  private static bindings(check: IResourceAuthorityCheck, operation: IResourceMutation, nonce: string): unknown[] {
    return [JSON.stringify(check), JSON.stringify(operation.intent), nonce, JSON.stringify(check.proof), operation.nonce];
  }

  private async uncertain(operation: IResourceMutation): Promise<void> {
    // Even if this RPC fails, a possibly committed execution/step claim still forbids another executor.
    try {
      await this.reservations.markUncertain(operation.operationId, operation.nonce);
    } catch {
      // No retry or unlock after an unknown outcome. The private operator inspects/reconciles it.
    }
  }

  async claim(operationId: string, operationNonce: string, knownOperation?: IResourceMutation): Promise<object | null> {
    const operation = knownOperation && knownOperation.operationId === operationId && knownOperation.nonce === operationNonce && knownOperation.state === 'reserved'
      ? knownOperation
      : await this.reservations.inspect(operationId);
    if (!operation || operation.nonce !== operationNonce || operation.state !== 'reserved') return null;
    let ownership: IResourceOwnership | null = null;
    let check: IResourceAuthorityCheck;
    if (this.validReusable(operation.authority)) {
      check = operation.authority;
    } else {
      const refreshed = await this.fresh(operation);
      check = refreshed.check;
      ownership = refreshed.ownership;
    }
    const claimNonce = crypto.randomUUID();
    try {
      const result = await this.db.prepare(`${RESOURCE_AUTHORITY_CTE}INSERT INTO resource_execution (operation_id, claim_nonce, state, claimed_at_ms)
SELECT m.operation_id, i.nonce, 'owned', t.now_ms ${RESOURCE_AUTHORITY_FROM}${joinMutation}${RESOURCE_AUTHORITY_GUARD}${bindingGuard}${originalWindowGuard}
ON CONFLICT (operation_id) DO NOTHING`).bind(...SqlResourceExecution.bindings(check, operation, claimNonce)).run();
      if (result.meta.changes === 0) return null;
      if (result.meta.changes !== 1) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const handle = Object.freeze({});
      this.handles.set(handle, { operation, claimNonce, ownership, check });
      return handle;
    } catch {
      await this.uncertain(operation);
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  /** Callback must drain external response bodies and report a definitive outcome, never an ambiguous response. */
  step<T>(handle: object, stepId: string, requestDigest: string, send: (checkpoint: () => void) => Promise<{ readonly confirmed: true; readonly value: T }>): Promise<T> {
    return this.runStep(handle, stepId, requestDigest, send);
  }

  plannedStep<T>(handle: object, planDigest: string, index: number, requestDigest: string, send: (checkpoint: () => void) => Promise<{ readonly confirmed: true; readonly value: T }>): Promise<T> {
    return this.plannedPhysicalStep(handle, planDigest, index, requestDigest, requestDigest, send);
  }

  /** The sealed logical byte request and the actual signed HTTP request have distinct digests. */
  plannedPhysicalStep<T>(handle: object, planDigest: string, index: number, sealedRequestDigest: string, physicalRequestDigest: string,
    send: (checkpoint: () => void) => Promise<{ readonly confirmed: true; readonly value: T }>): Promise<T> {
    if (!/^[a-f0-9]{64}$/.test(planDigest) || !Number.isSafeInteger(index) || index < -1 || index > 127) throw new IdentityError('INVALID_REQUEST');
    if (!/^[a-f0-9]{64}$/.test(sealedRequestDigest)) throw new IdentityError('INVALID_REQUEST');
    return this.runStep(handle, index === -1 ? 'stage-plan' : `apply-${index}`, physicalRequestDigest, send, { planDigest, index, sealedRequestDigest });
  }

  private async runStep<T>(handle: object, stepId: string, requestDigest: string, send: (checkpoint: () => void) => Promise<{ readonly confirmed: true; readonly value: T }>, plan?: { readonly planDigest: string; readonly index: number; readonly sealedRequestDigest: string }): Promise<T> {
    const held = this.handles.get(handle);
    if (!held) throw new IdentityError('INVALID_PASS');
    if (!AccessPassPolicy.text(stepId, 128) || !/^[a-f0-9]{64}$/.test(requestDigest)) throw new IdentityError('INVALID_REQUEST');
    const { operation, claimNonce } = held;
    const stepNonce = crypto.randomUUID();
    try {
      const reused = this.validReusable(held.check);
      const check = reused ? held.check : await this.checkForStep(held);
      const planGate = !plan ? '' : plan.index === -1
        ? ' AND EXISTS (SELECT 1 FROM resource_content_plans p WHERE p.operation_id = m.operation_id AND p.claim_nonce = e.claim_nonce AND p.plan_digest = ? AND p.stage_request_digest = ?)'
        : ` AND EXISTS (SELECT 1 FROM resource_content_plans p WHERE p.operation_id = m.operation_id AND p.claim_nonce = e.claim_nonce AND p.plan_digest = ? AND json_extract(p.steps_json, ?) = ?)
AND EXISTS (SELECT 1 FROM resource_execution_steps x WHERE x.operation_id = m.operation_id AND x.step_id = 'verify-plan' AND x.state = 'completed')
AND (? = 0 OR EXISTS (SELECT 1 FROM resource_execution_steps x WHERE x.operation_id = m.operation_id AND x.step_id = ? AND x.state = 'completed'))`;
      const planBindings = !plan ? [] : plan.index === -1 ? [plan.planDigest, plan.sealedRequestDigest]
        : [plan.planDigest, `$[${plan.index}].requestDigest`, plan.sealedRequestDigest, plan.index, `apply-${plan.index - 1}`];
      const result = await this.db.batch([
        this.db.prepare(`${RESOURCE_AUTHORITY_CTE}INSERT INTO resource_execution_steps
(operation_id, step_id, step_nonce, step_order, request_digest, authority_json, state, claimed_at_ms)
SELECT m.operation_id, ?, i.nonce, e.step_count + 1, ?, i.authority, 'claimed', t.now_ms ${RESOURCE_AUTHORITY_FROM}${joinMutation}
JOIN resource_execution e ON e.operation_id = m.operation_id
${RESOURCE_AUTHORITY_GUARD}${bindingGuard} AND e.claim_nonce = ? AND e.state = 'owned' AND e.step_count < 128
AND NOT EXISTS (SELECT 1 FROM resource_execution_steps x WHERE x.operation_id = m.operation_id AND (x.step_id = ? OR x.state <> 'completed'))${planGate}`)
          .bind(...SqlResourceExecution.bindings(check, operation, stepNonce).slice(0, 4), stepId, requestDigest, operation.nonce, claimNonce, stepId, ...planBindings),
        this.db.prepare('UPDATE resource_execution SET step_count = step_count + 1 WHERE operation_id = ? AND claim_nonce = ? AND state = \'owned\' '
          + 'AND EXISTS (SELECT 1 FROM resource_execution_steps WHERE operation_id = ? AND step_nonce = ?)').bind(operation.operationId, claimNonce, operation.operationId, stepNonce),
      ]);
      if (result[0].meta.changes !== 1 || result[1].meta.changes !== 1) {
        // Surface exact 401 vs 403 reason when SQL guard rejected a reused check (e.g. mid-mutation session revocation).
        if (reused) await this.fresh(operation);
        throw new IdentityError('FORBIDDEN');
      }
      const checkpoint = () => {
        const at = this.now();
        if (!Number.isSafeInteger(at) || at < 0 || operation.authority.checkedAtMs > at + RESOURCE_CLOCK_SKEW_MS || operation.authority.proof.expiresAt * 1000 <= at
          || check.checkedAtMs > at + RESOURCE_CLOCK_SKEW_MS || check.proof.expiresAt * 1000 <= at || check.sourceDeadlineMs <= at
          || check.cacheable && check.decisionDeadlineMs <= at) throw new IdentityError('FORBIDDEN');
      };
      checkpoint();
      const response = await send(checkpoint);
      checkpoint();
      if (!response || response.confirmed !== true) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const done = await this.db.prepare('UPDATE resource_execution_steps SET state = \'completed\' WHERE operation_id = ? AND step_nonce = ? AND state = \'claimed\' '
        + 'AND EXISTS (SELECT 1 FROM resource_execution e JOIN resource_mutations m ON m.operation_id = e.operation_id '
        + 'WHERE e.operation_id = ? AND e.claim_nonce = ? AND e.state = \'owned\' AND m.state = \'reserved\')')
        .bind(operation.operationId, stepNonce, operation.operationId, claimNonce).run();
      if (done.meta.changes !== 1) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return response.value;
    } catch (error) {
      this.handles.delete(handle);
      await this.uncertain(operation);
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  /** Immutable command -> exact byte plan binding, committed before staging or content writes. */
  async sealContentPlan(handle: object, seal: IResourceContentPlanSeal): Promise<void> {
    const held = this.handles.get(handle);
    if (!held) throw new IdentityError('INVALID_PASS');
    if (!seal || seal.commandDigest !== held.operation.intent.payloadDigest || seal.stagingRef !== held.operation.intent.recovery.stagingRef
      || ![seal.commandDigest, seal.planDigest, seal.stageRequestDigest].every((one) => /^[a-f0-9]{64}$/.test(one))
      || !Array.isArray(seal.steps) || seal.steps.length > 120
      || seal.steps.some((one: IResourceContentPlanSeal['steps'][number]) => !one || !AccessPassPolicy.text(one.key, 2048)
        || !/^[a-f0-9]{64}$/.test(one.requestDigest) || (one.method === 'put' ? !one.bodyDigest || !/^[a-f0-9]{64}$/.test(one.bodyDigest) : one.method !== 'delete' || one.bodyDigest !== null))) throw new IdentityError('INVALID_REQUEST');
    const { operation, claimNonce } = held;
    try {
      const check = await this.checkForStep(held);
      const result = await this.db.prepare(`${RESOURCE_AUTHORITY_CTE}INSERT INTO resource_content_plans
(operation_id,claim_nonce,command_digest,plan_digest,staging_ref,stage_request_digest,steps_json,created_at_ms)
SELECT m.operation_id,e.claim_nonce,?,?,?,?,?,t.now_ms ${RESOURCE_AUTHORITY_FROM}${joinMutation}
JOIN resource_execution e ON e.operation_id = m.operation_id ${RESOURCE_AUTHORITY_GUARD}${bindingGuard}
AND e.claim_nonce = ? AND e.state = 'owned' AND e.step_count + ? <= 128
AND NOT EXISTS (SELECT 1 FROM resource_execution_steps x WHERE x.operation_id = m.operation_id AND x.state <> 'completed')
ON CONFLICT (operation_id) DO NOTHING`)
        .bind(...SqlResourceExecution.bindings(check, operation, crypto.randomUUID()).slice(0, 4), seal.commandDigest, seal.planDigest,
          seal.stagingRef, seal.stageRequestDigest, JSON.stringify(seal.steps), operation.nonce, claimNonce, seal.steps.length + 2).run();
      if (result.meta.changes !== 1) throw new IdentityError('IDENTITY_UNAVAILABLE');
    } catch {
      this.handles.delete(handle);
      await this.uncertain(operation);
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async finish(handle: object): Promise<boolean> {
    const held = this.handles.get(handle);
    this.handles.delete(handle);
    if (!held) throw new IdentityError('INVALID_PASS');
    try {
      const result = await this.db.prepare('UPDATE resource_execution SET state = \'finished\' WHERE operation_id = ? AND claim_nonce = ? AND state = \'owned\' '
        + 'AND step_count > 0 AND NOT EXISTS (SELECT 1 FROM resource_execution_steps WHERE operation_id = ? AND state <> \'completed\') '
        + 'AND EXISTS (SELECT 1 FROM resource_mutations WHERE operation_id = ? AND nonce = ? AND state = \'reserved\') '
        + `AND NOT EXISTS (SELECT 1 FROM resource_content_plans p WHERE p.operation_id = resource_execution.operation_id AND (
NOT EXISTS (SELECT 1 FROM resource_execution_steps x WHERE x.operation_id = p.operation_id AND x.step_id = 'stage-plan' AND x.state = 'completed')
OR NOT EXISTS (SELECT 1 FROM resource_execution_steps x WHERE x.operation_id = p.operation_id AND x.step_id = 'verify-plan' AND x.state = 'completed')
OR EXISTS (SELECT 1 FROM json_each(p.steps_json) j WHERE NOT EXISTS (SELECT 1 FROM resource_execution_steps x WHERE x.operation_id = p.operation_id AND x.step_id = 'apply-' || j.key AND x.state = 'completed'))))`)
        .bind(held.operation.operationId, held.claimNonce, held.operation.operationId, held.operation.operationId, held.operation.nonce).run();
      if (result.meta.changes !== 1) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return true;
    } catch {
      await this.uncertain(held.operation);
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  /** Cleanly close an owned execution that refused during planning before claiming any I/O step or content plan. */
  async abortBeforeSteps(handle: object): Promise<boolean> {
    const held = this.handles.get(handle);
    this.handles.delete(handle);
    if (!held) throw new IdentityError('INVALID_PASS');
    try {
      const result = await this.db.prepare('UPDATE resource_execution SET state = \'finished\' WHERE operation_id = ? AND claim_nonce = ? AND state = \'owned\' '
        + 'AND step_count = 0 AND NOT EXISTS (SELECT 1 FROM resource_execution_steps WHERE operation_id = ?) '
        + 'AND NOT EXISTS (SELECT 1 FROM resource_content_plans WHERE operation_id = ?) '
        + 'AND EXISTS (SELECT 1 FROM resource_mutations WHERE operation_id = ? AND nonce = ? AND state = \'reserved\')')
        .bind(held.operation.operationId, held.claimNonce, held.operation.operationId, held.operation.operationId, held.operation.operationId, held.operation.nonce).run();
      if (result.meta.changes !== 1) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return true;
    } catch {
      await this.uncertain(held.operation);
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
