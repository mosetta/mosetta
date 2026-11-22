import { AccessPassPolicy, IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import type { TResourceOperation } from './model';
import { RESOURCE_SQL_NOW } from './reserveSql';

export const CONTENT_STAGING_LIKE = '__mosetta_mutations__/%/plan.json';
export const MEDIA_PUBLISH_STAGING_LIKE = 'saved/%';
export const MEDIA_SHARE_PAYLOAD_LIKE = '{"previewToken":%';
export const DEFAULT_UNCERTAIN_WITHOUT_PLAN_MS = 0;
export const DEFAULT_RESERVED_WITHOUT_PLAN_MS = 30_000;
export const DEFAULT_WITH_PLAN_MS = 60_000;
export const DEFAULT_ABANDONED_CREATION_MS = 5 * 60_000;

export type TReconcilableMutationKind = 'content' | 'media-publish' | 'media-share';

export interface IStaleContentPlanStep {
  readonly method: 'put' | 'delete';
  readonly key: string;
  readonly bodyDigest: string | null;
  readonly requestDigest: string;
}

export interface IStaleContentPlan {
  readonly commandDigest: string;
  readonly planDigest: string;
  readonly stagingRef: string;
  readonly stageRequestDigest: string;
  readonly steps: readonly IStaleContentPlanStep[];
  readonly createdAtMs: number;
}

export interface IStaleMediaPublication {
  readonly state: 'sealed' | 'published';
  readonly publicVersion: string | null;
  readonly requestDigest: string | null;
}

export interface IStaleContentMutation {
  readonly kind: TReconcilableMutationKind;
  readonly operationId: string;
  readonly nonce: string;
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
  readonly operation: TResourceOperation;
  readonly state: 'reserved' | 'uncertain';
  readonly stagingRef: string | null;
  readonly projection: boolean;
  readonly createdAtMs: number;
  readonly lastActivityMs: number;
  readonly hasPendingInit: boolean;
  readonly plan: IStaleContentPlan | null;
  readonly hasApplyStep: boolean;
  readonly completedApplySteps: readonly string[];
  readonly mediaPublication: IStaleMediaPublication | null;
  readonly hasMediaPublishCopyStep: boolean;
  readonly hasMediaPreviewLease: boolean;
}

export interface IReconcileTimingPolicy {
  /** Inactivity threshold for uncertain mutations without a sealed plan (default 0 ms). */
  readonly uncertainWithoutPlanMs?: number;
  /** Inactivity threshold for reserved mutations without a sealed plan (default 30_000 ms). */
  readonly reservedWithoutPlanMs?: number;
  /** Inactivity threshold for mutations that already sealed a plan/publication (default 60_000 ms). */
  readonly withPlanMs?: number;
}

interface ICandidateRow {
  operation_id: string;
  nonce: string;
  project_id: string;
  resource_id: string;
  incarnation: string;
  access_version: number;
  operation: TResourceOperation;
  state: 'reserved' | 'uncertain';
  staging_ref: string | null;
  recovery_payload: string | null;
  projection: number;
  created_at_ms: number;
  last_activity_ms: number;
  has_pending_init: number;
  plan_command_digest: string | null;
  plan_digest: string | null;
  plan_staging_ref: string | null;
  plan_stage_request_digest: string | null;
  plan_steps_json: string | null;
  plan_created_at_ms: number | null;
  has_apply_step: number;
  completed_apply_steps_json: string;
  media_pub_state: 'sealed' | 'published' | null;
  media_pub_version: string | null;
  media_pub_request_digest: string | null;
  has_media_publish_copy_step: number;
  has_media_preview_lease: number;
}

const EXCLUDE_MEDIA_TICKETS = 'NOT EXISTS (SELECT 1 FROM media_upload_tickets t WHERE t.issue_operation_id = m.operation_id OR t.publish_operation_id = m.operation_id)';

const RECONCILABLE_FAMILY_PREDICATE = `(
  m.staging_ref LIKE '${CONTENT_STAGING_LIKE}'
  OR (m.operation = 'publish' AND m.staging_ref LIKE '${MEDIA_PUBLISH_STAGING_LIKE}')
  OR (m.operation = 'metadata' AND m.staging_ref IS NULL AND m.recovery_payload LIKE '${MEDIA_SHARE_PAYLOAD_LIKE}')
)`;

const CANDIDATE_SELECT = `SELECT
  m.operation_id, m.nonce, m.project_id, m.resource_id, m.incarnation, m.access_version,
  m.operation, m.state, m.staging_ref, m.recovery_payload, m.projection, m.created_at_ms,
  MAX(
    m.created_at_ms,
    COALESCE(e.claimed_at_ms, 0),
    COALESCE((SELECT MAX(s.claimed_at_ms) FROM resource_execution_steps s WHERE s.operation_id = m.operation_id), 0),
    COALESCE(p.created_at_ms, 0)
  ) AS last_activity_ms,
  EXISTS (SELECT 1 FROM resource_initializations x WHERE x.operation_id = m.operation_id AND x.state = 'pending') AS has_pending_init,
  p.command_digest AS plan_command_digest,
  p.plan_digest AS plan_digest,
  p.staging_ref AS plan_staging_ref,
  p.stage_request_digest AS plan_stage_request_digest,
  p.steps_json AS plan_steps_json,
  p.created_at_ms AS plan_created_at_ms,
  EXISTS (SELECT 1 FROM resource_execution_steps s WHERE s.operation_id = m.operation_id AND s.step_id LIKE 'apply-%') AS has_apply_step,
  COALESCE((SELECT json_group_array(s.step_id) FROM resource_execution_steps s WHERE s.operation_id = m.operation_id AND s.step_id LIKE 'apply-%' AND s.state = 'completed'), '[]') AS completed_apply_steps_json,
  mp.state AS media_pub_state,
  mp.public_version AS media_pub_version,
  mp.request_digest AS media_pub_request_digest,
  EXISTS (SELECT 1 FROM resource_execution_steps s WHERE s.operation_id = m.operation_id AND s.step_id = 'media-publish-copy') AS has_media_publish_copy_step,
  EXISTS (SELECT 1 FROM media_preview_leases l WHERE l.operation_id = m.operation_id) AS has_media_preview_lease
FROM resource_mutations m
LEFT JOIN resource_execution e ON e.operation_id = m.operation_id
LEFT JOIN resource_content_plans p ON p.operation_id = m.operation_id
LEFT JOIN media_resource_publications mp ON mp.operation_id = m.operation_id`;

function kindOf(row: ICandidateRow): TReconcilableMutationKind {
  if (row.staging_ref?.startsWith('__mosetta_mutations__/')) return 'content';
  if (row.operation === 'publish' && row.staging_ref?.startsWith('saved/')) return 'media-publish';
  return 'media-share';
}

function parseCandidate(row: ICandidateRow): IStaleContentMutation {
  const plan: IStaleContentPlan | null = row.plan_digest !== null && row.plan_command_digest !== null
    && row.plan_staging_ref !== null && row.plan_stage_request_digest !== null && row.plan_steps_json !== null && row.plan_created_at_ms !== null
    ? {
      commandDigest: row.plan_command_digest,
      planDigest: row.plan_digest,
      stagingRef: row.plan_staging_ref,
      stageRequestDigest: row.plan_stage_request_digest,
      steps: JSON.parse(row.plan_steps_json) as IStaleContentPlanStep[],
      createdAtMs: row.plan_created_at_ms,
    }
    : null;
  const mediaPublication: IStaleMediaPublication | null = row.media_pub_state !== null
    ? {
      state: row.media_pub_state,
      publicVersion: row.media_pub_version,
      requestDigest: row.media_pub_request_digest,
    }
    : null;
  return {
    kind: kindOf(row),
    operationId: row.operation_id,
    nonce: row.nonce,
    projectId: row.project_id,
    resourceId: row.resource_id,
    incarnation: row.incarnation,
    accessVersion: row.access_version,
    operation: row.operation,
    state: row.state,
    stagingRef: row.staging_ref,
    projection: row.projection === 1,
    createdAtMs: row.created_at_ms,
    lastActivityMs: row.last_activity_ms,
    hasPendingInit: row.has_pending_init === 1,
    plan,
    hasApplyStep: row.has_apply_step === 1,
    completedApplySteps: JSON.parse(row.completed_apply_steps_json) as string[],
    mediaPublication,
    hasMediaPublishCopyStep: row.has_media_publish_copy_step === 1,
    hasMediaPreviewLease: row.has_media_preview_lease === 1,
  };
}

/**
 * Primary SQL primitive for safely fencing and settling stale content, site-icon, media-publish,
 * and media-share mutations. Strictly excludes media_upload_tickets and projectMemory mutations.
 */
export class SqlResourceReconciler {
  constructor(private readonly db: ISqlDatabase) {}

  async listStale(options: {
    readonly projectId?: string;
    readonly limit?: number;
    readonly policy?: IReconcileTimingPolicy;
    readonly nowMs?: number;
  } = {}): Promise<IStaleContentMutation[]> {
    const uncertainWithoutPlanMs = options.policy?.uncertainWithoutPlanMs ?? DEFAULT_UNCERTAIN_WITHOUT_PLAN_MS;
    const reservedWithoutPlanMs = options.policy?.reservedWithoutPlanMs ?? DEFAULT_RESERVED_WITHOUT_PLAN_MS;
    const withPlanMs = options.policy?.withPlanMs ?? DEFAULT_WITH_PLAN_MS;
    const limit = Math.max(1, Math.min(options.limit ?? 20, 100));
    const useClock = options.nowMs === undefined;
    const nowExpr = useClock ? RESOURCE_SQL_NOW : '?';
    const lastActivityExpr = `MAX(
      m.created_at_ms,
      COALESCE(e.claimed_at_ms, 0),
      COALESCE((SELECT MAX(s.claimed_at_ms) FROM resource_execution_steps s WHERE s.operation_id = m.operation_id), 0),
      COALESCE(p.created_at_ms, 0)
    )`;
    const hasSealedExpr = '(p.operation_id IS NOT NULL OR mp.operation_id IS NOT NULL)';
    const bindings: unknown[] = [];
    let where = `WHERE m.state IN ('reserved', 'uncertain') AND ${RECONCILABLE_FAMILY_PREDICATE} AND ${EXCLUDE_MEDIA_TICKETS}`;
    if (options.projectId !== undefined) {
      where += ' AND m.project_id = ?';
      bindings.push(options.projectId);
    }
    where += ` AND (
      (NOT ${hasSealedExpr} AND m.state = 'uncertain' AND (${nowExpr} - ${lastActivityExpr}) >= ?)
      OR (NOT ${hasSealedExpr} AND m.state = 'reserved' AND (${nowExpr} - ${lastActivityExpr}) >= ?)
      OR (${hasSealedExpr} AND (${nowExpr} - ${lastActivityExpr}) >= ?)
    )`;
    if (useClock) {
      bindings.push(uncertainWithoutPlanMs, reservedWithoutPlanMs, withPlanMs, limit);
    } else {
      bindings.push(options.nowMs, uncertainWithoutPlanMs, options.nowMs, reservedWithoutPlanMs, options.nowMs, withPlanMs, limit);
    }
    const result = await this.db.prepare(`${CANDIDATE_SELECT} ${where} ORDER BY m.created_at_ms ASC LIMIT ?`).bind(...bindings).all<ICandidateRow>();
    return result.results.map(parseCandidate);
  }

  /** Inspect an active/uncertain reconcilable mutation after fencing (returns null once already settled). */
  async inspect(operationId: string): Promise<IStaleContentMutation | null> {
    const row = await this.db.prepare(`${CANDIDATE_SELECT} WHERE m.operation_id = ? AND m.state IN ('reserved', 'uncertain') AND ${RECONCILABLE_FAMILY_PREDICATE} AND ${EXCLUDE_MEDIA_TICKETS}`)
      .bind(operationId).first<ICandidateRow>();
    return row ? parseCandidate(row) : null;
  }

  /**
   * Atomically fences a reserved mutation by flipping it to uncertain (which fires
   * resource_execution_uncertain, cutting off any zombie worker from further SQL steps),
   * then re-reads the authoritative post-fence snapshot.
   */
  async fence(operationId: string, nonce: string): Promise<IStaleContentMutation | null> {
    await this.db.prepare('UPDATE resource_mutations SET state = \'uncertain\' '
      + 'WHERE operation_id = ? AND nonce = ? AND state = \'reserved\' '
      + `AND (${RECONCILABLE_FAMILY_PREDICATE.replaceAll('m.', 'resource_mutations.')}) `
      + 'AND NOT EXISTS (SELECT 1 FROM media_upload_tickets t WHERE t.issue_operation_id = resource_mutations.operation_id OR t.publish_operation_id = resource_mutations.operation_id)')
      .bind(operationId, nonce).run();
    const current = await this.inspect(operationId);
    if (!current || current.nonce !== nonce || current.state !== 'uncertain') return null;
    return current;
  }

  /**
   * Cancel a fenced uncertain content mutation that never claimed any apply-* write step.
   * Safe for both existing live resources and pending resource_initializations (tombstones cleanly).
   */
  async cancelBeforeApply(operationId: string, nonce: string, evidence: string): Promise<boolean> {
    if (!AccessPassPolicy.text(evidence, 2048)) throw new IdentityError('INVALID_REQUEST');
    const gate = 'EXISTS (SELECT 1 FROM resource_mutations m WHERE m.operation_id = ? AND m.nonce = ? AND m.state = \'cancelled\')';
    try {
      const result = await this.db.batch([
        this.db.prepare('UPDATE resource_mutations SET state = \'cancelled\', result_json = \'{"applied":false}\', recovery_evidence = ? '
          + 'WHERE operation_id = ? AND nonce = ? AND state = \'uncertain\' '
          + 'AND staging_ref LIKE ? '
          + 'AND NOT EXISTS (SELECT 1 FROM media_upload_tickets t WHERE t.issue_operation_id = resource_mutations.operation_id OR t.publish_operation_id = resource_mutations.operation_id) '
          + 'AND NOT EXISTS (SELECT 1 FROM resource_execution_steps s WHERE s.operation_id = resource_mutations.operation_id AND s.step_id LIKE \'apply-%\')')
          .bind(evidence, operationId, nonce, CONTENT_STAGING_LIKE),
        this.db.prepare(`UPDATE resource_initializations SET state = 'aborted' WHERE operation_id = ? AND state = 'pending' AND ${gate}`)
          .bind(operationId, operationId, nonce),
        this.db.prepare('UPDATE resource_ownership SET state = \'tombstone\', scope_id = NULL, access_version = access_version + 1, active_operation_id = NULL '
          + 'WHERE active_operation_id = ? AND EXISTS (SELECT 1 FROM resource_mutations m WHERE m.operation_id = ? AND m.nonce = ? AND m.state = \'cancelled\' AND m.operation = \'save\') '
          + 'AND EXISTS (SELECT 1 FROM resource_initializations x WHERE x.project_id = resource_ownership.project_id AND x.resource_id = resource_ownership.resource_id AND x.operation_id = ? AND x.state = \'aborted\')')
          .bind(operationId, operationId, nonce, operationId),
        this.db.prepare(`UPDATE resource_ownership SET active_operation_id = NULL WHERE active_operation_id = ? AND ${gate}`)
          .bind(operationId, operationId, nonce),
        this.db.prepare(`DELETE FROM resource_projection_locks WHERE operation_id = ? AND ${gate}`)
          .bind(operationId, operationId, nonce),
        this.db.prepare(`DELETE FROM resource_lookup_locks WHERE operation_id = ? AND ${gate}`)
          .bind(operationId, operationId, nonce),
        this.db.prepare(`UPDATE resource_execution SET state = 'finished' WHERE operation_id = ? AND state <> 'finished' AND ${gate}`)
          .bind(operationId, operationId, nonce),
      ]);
      return result[0].meta.changes === 1;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  /**
   * Complete a fenced uncertain content mutation after all writes from its sealed content plan have been
   * verified/applied in R2. Applies move/delete ownership transitions and commits pending initializations.
   */
  async completeAfterApply(operationId: string, nonce: string, evidence: string): Promise<boolean> {
    if (!AccessPassPolicy.text(evidence, 2048)) throw new IdentityError('INVALID_REQUEST');
    const gate = 'EXISTS (SELECT 1 FROM resource_mutations m WHERE m.operation_id = ? AND m.nonce = ? AND m.state = \'completed\')';
    try {
      const result = await this.db.batch([
        this.db.prepare('UPDATE resource_mutations SET state = \'completed\', result_json = \'{"applied":true}\', recovery_evidence = ? '
          + 'WHERE operation_id = ? AND nonce = ? AND state = \'uncertain\' '
          + 'AND staging_ref LIKE ? '
          + 'AND EXISTS (SELECT 1 FROM resource_content_plans p WHERE p.operation_id = resource_mutations.operation_id) '
          + 'AND EXISTS (SELECT 1 FROM resource_ownership r WHERE r.project_id = resource_mutations.project_id AND r.resource_id = resource_mutations.resource_id '
          + 'AND r.incarnation = resource_mutations.incarnation AND r.access_version = resource_mutations.access_version '
          + 'AND r.state = \'live\' AND r.active_operation_id = resource_mutations.operation_id) '
          + 'AND (projection = 0 OR EXISTS (SELECT 1 FROM resource_projection_locks l WHERE l.operation_id = resource_mutations.operation_id))')
          .bind(evidence, operationId, nonce, CONTENT_STAGING_LIKE),
        this.db.prepare('UPDATE resource_ownership SET '
          + 'lookup_key = CASE WHEN (SELECT operation FROM resource_mutations WHERE operation_id = ?) = \'move\' THEN (SELECT json_extract(intent_json, \'$.move.lookupKey\') FROM resource_mutations WHERE operation_id = ?) ELSE lookup_key END, '
          + 'scope_id = CASE WHEN (SELECT operation FROM resource_mutations WHERE operation_id = ?) = \'delete\' THEN NULL WHEN (SELECT operation FROM resource_mutations WHERE operation_id = ?) = \'move\' THEN (SELECT json_extract(intent_json, \'$.move.scopeId\') FROM resource_mutations WHERE operation_id = ?) ELSE scope_id END, '
          + 'access_version = access_version + CASE WHEN (SELECT operation FROM resource_mutations WHERE operation_id = ?) IN (\'move\', \'delete\') THEN 1 ELSE 0 END, '
          + 'state = CASE WHEN (SELECT operation FROM resource_mutations WHERE operation_id = ?) = \'delete\' THEN \'tombstone\' ELSE state END, active_operation_id = NULL '
          + `WHERE active_operation_id = ? AND ${gate}`)
          .bind(operationId, operationId, operationId, operationId, operationId, operationId, operationId, operationId, operationId, nonce),
        this.db.prepare(`DELETE FROM resource_projection_locks WHERE operation_id = ? AND ${gate}`)
          .bind(operationId, operationId, nonce),
        this.db.prepare(`DELETE FROM resource_lookup_locks WHERE operation_id = ? AND ${gate}`)
          .bind(operationId, operationId, nonce),
        this.db.prepare(`UPDATE resource_initializations SET state = 'committed' WHERE operation_id = ? AND state = 'pending' AND ${gate}`)
          .bind(operationId, operationId, nonce),
        this.db.prepare(`UPDATE resource_execution SET state = 'finished' WHERE operation_id = ? AND state <> 'finished' AND ${gate}`)
          .bind(operationId, operationId, nonce),
      ]);
      return result[0].meta.changes === 1;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  /** Settle a fenced media.share mutation (zero R2 writes: complete if lease exists, otherwise cancel). */
  async settleMediaShare(operationId: string, nonce: string, applied: boolean, evidence: string): Promise<boolean> {
    if (!AccessPassPolicy.text(evidence, 2048)) throw new IdentityError('INVALID_REQUEST');
    const state = applied ? 'completed' : 'cancelled';
    const leaseGuard = applied
      ? 'AND EXISTS (SELECT 1 FROM media_preview_leases l WHERE l.operation_id = resource_mutations.operation_id)'
      : 'AND NOT EXISTS (SELECT 1 FROM media_preview_leases l WHERE l.operation_id = resource_mutations.operation_id)';
    const gate = 'EXISTS (SELECT 1 FROM resource_mutations m WHERE m.operation_id = ? AND m.nonce = ? AND m.state = ?)';
    try {
      const result = await this.db.batch([
        this.db.prepare('UPDATE resource_mutations SET state = ?, result_json = ?, recovery_evidence = ? '
          + 'WHERE operation_id = ? AND nonce = ? AND state = \'uncertain\' '
          + 'AND operation = \'metadata\' AND staging_ref IS NULL AND recovery_payload LIKE ? '
          + leaseGuard)
          .bind(state, JSON.stringify({ applied }), evidence, operationId, nonce, MEDIA_SHARE_PAYLOAD_LIKE),
        this.db.prepare(`UPDATE resource_ownership SET active_operation_id = NULL WHERE active_operation_id = ? AND ${gate}`)
          .bind(operationId, operationId, nonce, state),
        this.db.prepare(`DELETE FROM resource_projection_locks WHERE operation_id = ? AND ${gate}`)
          .bind(operationId, operationId, nonce, state),
        this.db.prepare(`UPDATE resource_execution SET state = 'finished' WHERE operation_id = ? AND state <> 'finished' AND ${gate}`)
          .bind(operationId, operationId, nonce, state),
      ]);
      return result[0].meta.changes === 1;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  /** Cancel a fenced media.publish mutation that never claimed media-publish-copy. */
  async cancelMediaPublishBeforeCopy(operationId: string, nonce: string, evidence: string): Promise<boolean> {
    if (!AccessPassPolicy.text(evidence, 2048)) throw new IdentityError('INVALID_REQUEST');
    const gate = 'EXISTS (SELECT 1 FROM resource_mutations m WHERE m.operation_id = ? AND m.nonce = ? AND m.state = \'cancelled\')';
    try {
      const result = await this.db.batch([
        this.db.prepare('UPDATE resource_mutations SET state = \'cancelled\', result_json = \'{"applied":false}\', recovery_evidence = ? '
          + 'WHERE operation_id = ? AND nonce = ? AND state = \'uncertain\' '
          + 'AND operation = \'publish\' AND staging_ref LIKE ? '
          + 'AND NOT EXISTS (SELECT 1 FROM resource_execution_steps s WHERE s.operation_id = resource_mutations.operation_id AND s.step_id = \'media-publish-copy\') '
          + 'AND NOT EXISTS (SELECT 1 FROM media_resource_publications p WHERE p.operation_id = resource_mutations.operation_id AND p.public_version IS NOT NULL)')
          .bind(evidence, operationId, nonce, MEDIA_PUBLISH_STAGING_LIKE),
        this.db.prepare(`DELETE FROM media_resource_publications WHERE operation_id = ? AND state = 'sealed' AND public_version IS NULL AND ${gate}`)
          .bind(operationId, operationId, nonce),
        this.db.prepare(`UPDATE resource_ownership SET active_operation_id = NULL WHERE active_operation_id = ? AND ${gate}`)
          .bind(operationId, operationId, nonce),
        this.db.prepare(`DELETE FROM resource_projection_locks WHERE operation_id = ? AND ${gate}`)
          .bind(operationId, operationId, nonce),
        this.db.prepare(`UPDATE resource_execution SET state = 'finished' WHERE operation_id = ? AND state <> 'finished' AND ${gate}`)
          .bind(operationId, operationId, nonce),
      ]);
      return result[0].meta.changes === 1;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  /** Complete a fenced media.publish mutation whose public copy was already recorded in media_resource_publications. */
  async completeMediaPublishAfterCopy(operationId: string, nonce: string, evidence: string): Promise<boolean> {
    if (!AccessPassPolicy.text(evidence, 2048)) throw new IdentityError('INVALID_REQUEST');
    const gate = 'EXISTS (SELECT 1 FROM resource_mutations m WHERE m.operation_id = ? AND m.nonce = ? AND m.state = \'completed\')';
    try {
      const result = await this.db.batch([
        this.db.prepare('UPDATE resource_mutations SET state = \'completed\', result_json = \'{"applied":true}\', recovery_evidence = ? '
          + 'WHERE operation_id = ? AND nonce = ? AND state = \'uncertain\' '
          + 'AND operation = \'publish\' AND staging_ref LIKE ? '
          + 'AND EXISTS (SELECT 1 FROM media_resource_publications p WHERE p.operation_id = resource_mutations.operation_id AND p.public_version IS NOT NULL AND p.request_digest IS NOT NULL)')
          .bind(evidence, operationId, nonce, MEDIA_PUBLISH_STAGING_LIKE),
        this.db.prepare(`UPDATE resource_execution SET state = 'finished' WHERE operation_id = ? AND state <> 'finished' AND ${gate}`)
          .bind(operationId, operationId, nonce),
        this.db.prepare(`UPDATE media_resource_publications SET state = 'published' WHERE operation_id = ? AND state = 'sealed' AND public_version IS NOT NULL AND request_digest IS NOT NULL AND ${gate}`)
          .bind(operationId, operationId, nonce),
        this.db.prepare(`UPDATE resource_ownership SET active_operation_id = NULL WHERE active_operation_id = ? AND ${gate}`)
          .bind(operationId, operationId, nonce),
        this.db.prepare(`DELETE FROM resource_projection_locks WHERE operation_id = ? AND ${gate}`)
          .bind(operationId, operationId, nonce),
      ]);
      return result[0].meta.changes === 1;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  /** Close orphaned resource_execution rows whose parent mutation is already terminal (completed/cancelled). */
  async finishSettledExecutions(projectId?: string): Promise<number> {
    const sql = projectId === undefined
      ? 'UPDATE resource_execution SET state = \'finished\' WHERE state <> \'finished\' '
        + 'AND EXISTS (SELECT 1 FROM resource_mutations m WHERE m.operation_id = resource_execution.operation_id AND m.state IN (\'completed\', \'cancelled\'))'
      : 'UPDATE resource_execution SET state = \'finished\' WHERE state <> \'finished\' '
        + 'AND EXISTS (SELECT 1 FROM resource_mutations m WHERE m.operation_id = resource_execution.operation_id AND m.project_id = ? AND m.state IN (\'completed\', \'cancelled\'))';
    const stmt = projectId === undefined ? this.db.prepare(sql) : this.db.prepare(sql).bind(projectId);
    try {
      const result = await stmt.run();
      return result.meta.changes ?? 0;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  /**
   * Retire abandoned ready=0 project creations older than olderThanMs (default 5 min) so an
   * interrupted createSite never permanently locks a person's project quota.
   */
  async abandonStaleCreations(options: {
    readonly personId?: string;
    readonly projectId?: string;
    readonly olderThanMs?: number;
    readonly nowMs?: number;
  } = {}): Promise<number> {
    const olderThanMs = options.olderThanMs ?? DEFAULT_ABANDONED_CREATION_MS;
    const useClock = options.nowMs === undefined;
    const nowExpr = useClock ? RESOURCE_SQL_NOW : '?';
    const where: string[] = [
      'c.state IN (\'running\', \'uncertain\')',
      'p.ready = 0',
      'p.status = \'active\'',
      `(${nowExpr} - c.created_at_ms) >= ?`,
    ];
    const bindings: unknown[] = useClock ? [olderThanMs] : [options.nowMs, olderThanMs];
    if (options.personId !== undefined) {
      where.push('c.person_id = ?');
      bindings.push(options.personId);
    }
    if (options.projectId !== undefined) {
      where.push('c.project_id = ?');
      bindings.push(options.projectId);
    }
    try {
      const found = await this.db.prepare(
        `SELECT c.id, c.project_id FROM project_creations c JOIN projects p ON p.id = c.project_id WHERE ${where.join(' AND ')} LIMIT 50`,
      ).bind(...bindings).all<{ id: string; project_id: string }>();
      if (!found.results.length) return 0;
      const stmts = found.results.flatMap((row) => [
        this.db.prepare('UPDATE project_creations SET state = \'uncertain\' WHERE id = ? AND state = \'running\'').bind(row.id),
        this.db.prepare('UPDATE projects SET status = \'deleted\' WHERE id = ? AND ready = 0 AND status = \'active\'').bind(row.project_id),
      ]);
      const results = await this.db.batch(stmts);
      let abandoned = 0;
      for (let i = 1; i < results.length; i += 2) {
        if ((results[i].meta.changes ?? 0) > 0) abandoned++;
      }
      return abandoned;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
