import { ProjectCataloguePolicy } from '@mosetta/identity';
import { StoreCapabilityCore } from '@mosetta/stores';
import type { IStoreCapability, IStoreConnector } from '@mosetta/stores';
import {
  DEFAULT_WITH_PLAN_MS,
  SqlProjectResourceCatalogues,
  SqlResourceReconciler,
} from '@mosetta/tenancy';
import type {
  IProjectRecord,
  IReconcileTimingPolicy,
  ISqlDatabase,
  IStaleContentMutation,
} from '@mosetta/tenancy';
import { contentRequestDigest } from './contentPlanning';
import type { IContentWrite, IContentWritePlan } from './contentPlanning';
import { logTelemetry, safeErrorOf } from '../../platform/telemetry';

export type TReconcileAction = 'cancelled' | 'completed' | 'skipped';

export interface IReconcileOutcome {
  readonly operationId: string;
  readonly projectId: string;
  readonly action: TReconcileAction;
  readonly reason: string;
}

export interface IReconcileSummary {
  readonly reconciled: number;
  readonly cancelled: number;
  readonly completed: number;
  readonly skipped: number;
  readonly details: readonly IReconcileOutcome[];
}

export interface IContentReconcilerInput {
  readonly database: ISqlDatabase;
  readonly openStore?: (projectId: string) => Promise<IStoreCapability | null>;
  readonly policy?: IReconcileTimingPolicy;
  readonly now?: () => number;
}

/** Build a trusted Root store opener for content reconciliation from the project's primary source record. */
export function contentReconcilerStoreOpener(
  database: ISqlDatabase,
  providers: (project: IProjectRecord) => readonly IStoreConnector[],
  fetchImpl: typeof fetch = (request, init) => fetch(request, init),
): (projectId: string) => Promise<IStoreCapability | null> {
  const catalogues = new SqlProjectResourceCatalogues(database);
  return async (projectId: string): Promise<IStoreCapability | null> => {
    try {
      const source = await catalogues.source(projectId);
      if (source.project.status !== 'active' || source.sourceKey === null) return null;
      const provider = providers(source.project).find(
        (one) => one.store === 'content' && one.intent === 'read-write' && one.connector.transport === 's3',
      );
      if (!provider) return null;
      return new StoreCapabilityCore({ provider, mode: 'read-write' }, (request, init) => fetchImpl(request, { ...init, redirect: 'manual' }));
    } catch {
      return null;
    }
  };
}

async function bestEffortDeleteStaging(store: IStoreCapability | null, stagingRef: string): Promise<void> {
  if (!store) return;
  try {
    const res = await store.delete(stagingRef);
    await res.body?.cancel();
  } catch {
    // Cleanup of staging plan is best-effort after SQLite has already settled.
  }
}

/**
 * Portable Layer 3 self-healing reconciler for stale content/icon mutations.
 * - Pre-plan or pre-apply mutations are fenced in SQLite and cancelled cleanly.
 * - Post-apply mutations are verified against their sealed plan.json digest and rolled forward idempotently.
 */
export class ContentMutationReconciler {
  readonly #sql: SqlResourceReconciler;

  readonly #openStore?: (projectId: string) => Promise<IStoreCapability | null>;

  readonly #policy?: IReconcileTimingPolicy;

  readonly #now?: () => number;

  constructor(input: IContentReconcilerInput) {
    this.#sql = new SqlResourceReconciler(input.database);
    this.#openStore = input.openStore;
    this.#policy = input.policy;
    this.#now = input.now;
  }

  async reconcile(options: {
    readonly projectId?: string;
    readonly limit?: number;
    readonly policy?: IReconcileTimingPolicy;
  } = {}): Promise<IReconcileSummary> {
    const policy = options.policy ?? this.#policy;
    const nowMs = this.#now?.();
    const candidates = await this.#sql.listStale({
      projectId: options.projectId,
      limit: options.limit,
      policy,
      nowMs,
    });
    const details: IReconcileOutcome[] = [];
    let cancelled = 0;
    let completed = 0;
    let skipped = 0;
    for (const candidate of candidates) {
      const outcome = await this.#reconcileOne(candidate, policy, nowMs);
      details.push(outcome);
      if (outcome.action === 'cancelled') cancelled++;
      else if (outcome.action === 'completed') completed++;
      else skipped++;
    }
    const healedExecutions = await this.#sql.finishSettledExecutions(options.projectId);
    if (healedExecutions > 0) {
      logTelemetry('info', 'content.reconcile.executions_finished', {
        projectId: options.projectId ?? null,
        count: healedExecutions,
      });
    }
    const abandonedCreations = await this.#sql.abandonStaleCreations({ projectId: options.projectId, nowMs });
    if (abandonedCreations > 0) {
      logTelemetry('info', 'content.reconcile.creations_abandoned', {
        projectId: options.projectId ?? null,
        count: abandonedCreations,
      });
    }
    return { reconciled: cancelled + completed + healedExecutions + abandonedCreations, cancelled, completed, skipped, details };
  }

  async #reconcileOne(
    candidate: IStaleContentMutation,
    policy: IReconcileTimingPolicy | undefined,
    nowMs: number | undefined,
  ): Promise<IReconcileOutcome> {
    const started = Date.now();
    try {
      const fenced = await this.#sql.fence(candidate.operationId, candidate.nonce);
      if (!fenced) {
        return { operationId: candidate.operationId, projectId: candidate.projectId, action: 'skipped', reason: 'already_settled' };
      }

      if (fenced.kind === 'media-share') {
        const applied = fenced.hasMediaPreviewLease;
        const evidence = applied
          ? 'Auto-reconciled stale media.share mutation after lease issuance'
          : 'Auto-reconciled stale media.share mutation without issued lease; zero R2 writes';
        const ok = await this.#sql.settleMediaShare(fenced.operationId, fenced.nonce, applied, evidence);
        if (!ok) {
          return { operationId: fenced.operationId, projectId: fenced.projectId, action: 'skipped', reason: 'media_share_cas_lost' };
        }
        const action: TReconcileAction = applied ? 'completed' : 'cancelled';
        const reason = applied ? 'media_share_lease_completed' : 'media_share_stale_cancelled';
        logTelemetry('info', 'content.reconcile.settled', {
          projectId: fenced.projectId,
          operationId: fenced.operationId,
          kind: fenced.kind,
          operation: fenced.operation,
          action,
          reason,
          durationMs: Date.now() - started,
        });
        return { operationId: fenced.operationId, projectId: fenced.projectId, action, reason };
      }

      if (fenced.kind === 'media-publish') {
        const withPlanMs = policy?.withPlanMs ?? DEFAULT_WITH_PLAN_MS;
        const currentNow = nowMs ?? Date.now();
        if (fenced.mediaPublication && currentNow - fenced.lastActivityMs < withPlanMs) {
          logTelemetry('warn', 'content.reconcile.skipped', {
            projectId: fenced.projectId,
            operationId: fenced.operationId,
            kind: fenced.kind,
            reason: 'media_publication_too_recent_after_fence',
          });
          return { operationId: fenced.operationId, projectId: fenced.projectId, action: 'skipped', reason: 'media_publication_too_recent_after_fence' };
        }
        if (fenced.mediaPublication?.publicVersion && fenced.mediaPublication.requestDigest) {
          const ok = await this.#sql.completeMediaPublishAfterCopy(
            fenced.operationId,
            fenced.nonce,
            'Auto-reconciled stale media.publish mutation after recorded public copy',
          );
          if (!ok) {
            return { operationId: fenced.operationId, projectId: fenced.projectId, action: 'skipped', reason: 'media_publish_complete_cas_lost' };
          }
          logTelemetry('info', 'content.reconcile.settled', {
            projectId: fenced.projectId,
            operationId: fenced.operationId,
            kind: fenced.kind,
            operation: fenced.operation,
            action: 'completed',
            reason: 'media_publish_copied_completed',
            durationMs: Date.now() - started,
          });
          return { operationId: fenced.operationId, projectId: fenced.projectId, action: 'completed', reason: 'media_publish_copied_completed' };
        }
        if (!fenced.hasMediaPublishCopyStep) {
          const ok = await this.#sql.cancelMediaPublishBeforeCopy(
            fenced.operationId,
            fenced.nonce,
            'Auto-reconciled stale media.publish mutation before public R2 copy',
          );
          if (!ok) {
            return { operationId: fenced.operationId, projectId: fenced.projectId, action: 'skipped', reason: 'media_publish_cancel_cas_lost' };
          }
          logTelemetry('info', 'content.reconcile.settled', {
            projectId: fenced.projectId,
            operationId: fenced.operationId,
            kind: fenced.kind,
            operation: fenced.operation,
            action: 'cancelled',
            reason: 'media_publish_stale_before_copy',
            durationMs: Date.now() - started,
          });
          return { operationId: fenced.operationId, projectId: fenced.projectId, action: 'cancelled', reason: 'media_publish_stale_before_copy' };
        }
        logTelemetry('error', 'content.reconcile.skipped', {
          projectId: fenced.projectId,
          operationId: fenced.operationId,
          kind: fenced.kind,
          reason: 'media_publish_copy_uncertain',
        });
        return { operationId: fenced.operationId, projectId: fenced.projectId, action: 'skipped', reason: 'media_publish_copy_uncertain' };
      }

      // Case 1: No sealed plan exists after fencing -> guaranteed zero R2 writes.
      if (!fenced.plan) {
        const evidence = 'Auto-reconciled stale mutation before sealed content plan; zero mutating R2 writes';
        const ok = await this.#sql.cancelBeforeApply(fenced.operationId, fenced.nonce, evidence);
        if (!ok) {
          return { operationId: fenced.operationId, projectId: fenced.projectId, action: 'skipped', reason: 'cancel_cas_lost' };
        }
        logTelemetry('info', 'content.reconcile.settled', {
          projectId: fenced.projectId,
          operationId: fenced.operationId,
          operation: fenced.operation,
          action: 'cancelled',
          reason: 'stale_before_plan',
          durationMs: Date.now() - started,
        });
        return { operationId: fenced.operationId, projectId: fenced.projectId, action: 'cancelled', reason: 'stale_before_plan' };
      }

      // Re-check post-fence staleness in case the original worker sealed a plan just before fencing.
      const withPlanMs = policy?.withPlanMs ?? DEFAULT_WITH_PLAN_MS;
      const currentNow = nowMs ?? Date.now();
      if (currentNow - fenced.lastActivityMs < withPlanMs) {
        logTelemetry('warn', 'content.reconcile.skipped', {
          projectId: fenced.projectId,
          operationId: fenced.operationId,
          reason: 'plan_too_recent_after_fence',
          ageMs: currentNow - fenced.lastActivityMs,
          thresholdMs: withPlanMs,
        });
        return { operationId: fenced.operationId, projectId: fenced.projectId, action: 'skipped', reason: 'plan_too_recent_after_fence' };
      }

      const store = this.#openStore ? await this.#openStore(fenced.projectId) : null;

      // Case 2: Plan was sealed (and possibly staged), but apply-0 was never claimed -> no page files mutated.
      if (!fenced.hasApplyStep) {
        const evidence = 'Auto-reconciled stale mutation after sealed plan before apply-0; no resource files written';
        const ok = await this.#sql.cancelBeforeApply(fenced.operationId, fenced.nonce, evidence);
        if (!ok) {
          return { operationId: fenced.operationId, projectId: fenced.projectId, action: 'skipped', reason: 'cancel_cas_lost' };
        }
        await bestEffortDeleteStaging(store, fenced.plan.stagingRef);
        logTelemetry('info', 'content.reconcile.settled', {
          projectId: fenced.projectId,
          operationId: fenced.operationId,
          operation: fenced.operation,
          action: 'cancelled',
          reason: 'stale_before_apply',
          durationMs: Date.now() - started,
        });
        return { operationId: fenced.operationId, projectId: fenced.projectId, action: 'cancelled', reason: 'stale_before_apply' };
      }

      // Case 3: apply-0 was already claimed -> verify sealed plan.json in R2 and roll forward idempotently.
      if (!store) {
        logTelemetry('warn', 'content.reconcile.skipped', {
          projectId: fenced.projectId,
          operationId: fenced.operationId,
          reason: 'no_content_store',
        });
        return { operationId: fenced.operationId, projectId: fenced.projectId, action: 'skipped', reason: 'no_content_store' };
      }

      const planRes = await store.get(fenced.plan.stagingRef);
      if (!planRes.ok) {
        const status = planRes.status;
        await planRes.body?.cancel();
        const reason = status === 404 ? 'staging_missing_after_apply' : `staging_read_http_${status}`;
        logTelemetry('error', 'content.reconcile.skipped', {
          projectId: fenced.projectId,
          operationId: fenced.operationId,
          reason,
          status,
        });
        return { operationId: fenced.operationId, projectId: fenced.projectId, action: 'skipped', reason };
      }

      const planBytes = await planRes.text();
      const actualPlanDigest = await ProjectCataloguePolicy.hash(planBytes);
      if (actualPlanDigest !== fenced.plan.planDigest) {
        logTelemetry('error', 'content.reconcile.skipped', {
          projectId: fenced.projectId,
          operationId: fenced.operationId,
          reason: 'plan_digest_mismatch',
        });
        return { operationId: fenced.operationId, projectId: fenced.projectId, action: 'skipped', reason: 'plan_digest_mismatch' };
      }

      let verified: IContentWritePlan;
      try {
        verified = JSON.parse(planBytes) as IContentWritePlan;
      } catch {
        logTelemetry('error', 'content.reconcile.skipped', {
          projectId: fenced.projectId,
          operationId: fenced.operationId,
          reason: 'plan_json_invalid',
        });
        return { operationId: fenced.operationId, projectId: fenced.projectId, action: 'skipped', reason: 'plan_json_invalid' };
      }

      if (verified.v !== 1 || verified.commandDigest !== fenced.plan.commandDigest
        || !Array.isArray(verified.writes) || verified.writes.length !== fenced.plan.steps.length) {
        logTelemetry('error', 'content.reconcile.skipped', {
          projectId: fenced.projectId,
          operationId: fenced.operationId,
          reason: 'plan_shape_mismatch',
        });
        return { operationId: fenced.operationId, projectId: fenced.projectId, action: 'skipped', reason: 'plan_shape_mismatch' };
      }

      const writes: readonly IContentWrite[] = verified.writes;
      // Validate every write against the sealed SQL steps before sending a single R2 request.
      for (const [index, write] of writes.entries()) {
        const sealed = fenced.plan.steps[index];
        const bodyDigest = write.body === null ? null : await ProjectCataloguePolicy.hash(write.body);
        const requestDigest = await contentRequestDigest(write.method, write.key, bodyDigest, write.condition);
        if (write.method !== sealed.method || write.key !== sealed.key
          || bodyDigest !== sealed.bodyDigest || requestDigest !== sealed.requestDigest
          || (write.method === 'put' && write.body === null)) {
          logTelemetry('error', 'content.reconcile.skipped', {
            projectId: fenced.projectId,
            operationId: fenced.operationId,
            reason: 'plan_step_digest_mismatch',
            stepIndex: index,
          });
          return { operationId: fenced.operationId, projectId: fenced.projectId, action: 'skipped', reason: 'plan_step_digest_mismatch' };
        }
      }

      const completedSteps = new Set(fenced.completedApplySteps);
      for (const [index, write] of writes.entries()) {
        if (completedSteps.has(`apply-${index}`)) continue;
        if (write.method === 'delete') {
          const res = await store.delete(write.key);
          const ok = res.ok || res.status === 404;
          await res.body?.cancel();
          if (!ok) {
            logTelemetry('error', 'content.reconcile.skipped', {
              projectId: fenced.projectId,
              operationId: fenced.operationId,
              reason: `apply_delete_http_${res.status}`,
              stepIndex: index,
            });
            return { operationId: fenced.operationId, projectId: fenced.projectId, action: 'skipped', reason: `apply_delete_http_${res.status}` };
          }
          continue;
        }
        const putRes = await store.put(write.key, write.body!, write.condition);
        const putStatus = putRes.status;
        const putOk = putRes.ok;
        await putRes.arrayBuffer();
        if (putOk) continue;
        if (putStatus === 412) {
          // Idempotent roll-forward: verify whether the interrupted worker already wrote the exact sealed bytes.
          const existing = await store.get(write.key);
          if (!existing.ok) {
            const getStatus = existing.status;
            await existing.body?.cancel();
            logTelemetry('error', 'content.reconcile.skipped', {
              projectId: fenced.projectId,
              operationId: fenced.operationId,
              reason: `apply_412_verify_http_${getStatus}`,
              stepIndex: index,
            });
            return { operationId: fenced.operationId, projectId: fenced.projectId, action: 'skipped', reason: `apply_412_verify_http_${getStatus}` };
          }
          const actual = await existing.text();
          const actualDigest = await ProjectCataloguePolicy.hash(actual);
          if (actualDigest === write.bodyDigest) continue;
          logTelemetry('error', 'content.reconcile.skipped', {
            projectId: fenced.projectId,
            operationId: fenced.operationId,
            reason: 'apply_412_digest_mismatch',
            stepIndex: index,
          });
          return { operationId: fenced.operationId, projectId: fenced.projectId, action: 'skipped', reason: 'apply_412_digest_mismatch' };
        }
        logTelemetry('error', 'content.reconcile.skipped', {
          projectId: fenced.projectId,
          operationId: fenced.operationId,
          reason: `apply_put_http_${putStatus}`,
          stepIndex: index,
        });
        return { operationId: fenced.operationId, projectId: fenced.projectId, action: 'skipped', reason: `apply_put_http_${putStatus}` };
      }

      const evidence = `Auto-reconciled sealed content plan (${writes.length} writes verified/applied)`;
      const settled = await this.#sql.completeAfterApply(fenced.operationId, fenced.nonce, evidence);
      if (!settled) {
        return { operationId: fenced.operationId, projectId: fenced.projectId, action: 'skipped', reason: 'complete_cas_lost' };
      }
      await bestEffortDeleteStaging(store, fenced.plan.stagingRef);
      logTelemetry('info', 'content.reconcile.settled', {
        projectId: fenced.projectId,
        operationId: fenced.operationId,
        operation: fenced.operation,
        action: 'completed',
        writes: verified.writes.length,
        durationMs: Date.now() - started,
      });
      return { operationId: fenced.operationId, projectId: fenced.projectId, action: 'completed', reason: 'rolled_forward' };
    } catch (error) {
      logTelemetry('error', 'content.reconcile.skipped', {
        projectId: candidate.projectId,
        operationId: candidate.operationId,
        reason: 'unexpected_error',
        error: safeErrorOf(error),
      });
      return { operationId: candidate.operationId, projectId: candidate.projectId, action: 'skipped', reason: 'unexpected_error' };
    }
  }
}
