import { CurrentIdentity, GrantCeilings, IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import { AccessPolicy } from '@mosetta/identity/authorization';
import type { IAccessProof } from '@mosetta/identity';
import { SqlIdentitySessions, SqlProjectRetirements, SqlRegistry, SqlResourceReconciler } from '@mosetta/tenancy';
import type { IProjectRecord, IProjectRetirementReceipt, IProjectRetirementRecord, IResourceAuthorityCheck } from '@mosetta/tenancy';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '../../bridges/sourcePolicyPort';
import { ProjectPermissionCatalogues } from '../../permissions/projectPermissions';
import { rootResourceRuntime } from '../resourceRuntime';
import type { IRootResourceRuntimeConfig } from '../resourceRuntime';
import { logTelemetry } from '../../platform/telemetry';
import { isProtectedProject, schedulePurge } from '../../gc/projectPurge';
import type { IProjectPurgePorts } from '../../gc/projectPurge';
import { PlatformActor } from './platformActor';
import { PlatformControlFailure } from './platformControl';

export interface IRootProjectRetirementRuntime extends IRootResourceRuntimeConfig {
  readonly projectPurge?: IProjectPurgePorts;
  readonly sourcePolicy: IRootSourcePolicyPort;
  readonly fetch: typeof fetch;
  readonly cabinetProjectId: string;
  readonly templateSubdomain: string;
}

/** Fresh Root event only. The selected original pass is never returned or stored in SQL. */
export class RootProjectRetirement {
  readonly #token: string;

  readonly #actor: PlatformActor;

  readonly #store: SqlProjectRetirements;

  readonly #key: Promise<string>;

  private readonly projectId: string;

  private readonly confirm: string;

  private readonly config: IRootProjectRetirementRuntime;

  private readonly source: IRootSourceAdmission;

  constructor(
    ...args: [
      originalPass: string,
      projectId: string,
      confirm: string,
      config: IRootProjectRetirementRuntime,
      source: IRootSourceAdmission,
    ]
  ) {
    const [originalPass, projectId, confirm, config, source] = args;
    if (!projectId || typeof confirm !== 'string' || confirm.length > 64) throw new IdentityError('INVALID_REQUEST');
    if (!config.cabinetProjectId || !config.templateSubdomain || !Number.isSafeInteger(config.ttlMs) || config.ttlMs < 0) throw new IdentityError('INVALID_CONFIG');
    this.#token = originalPass;
    this.projectId = projectId;
    this.confirm = confirm;
    this.config = config;
    this.source = source;
    this.#actor = new PlatformActor(originalPass, config.verifier, config.database, source, config.sourcePolicy);
    this.#store = new SqlProjectRetirements(config.database);
    this.#key = ProjectCataloguePolicy.hash(originalPass);
  }

  private async historical(proof: IAccessProof, record: IProjectRetirementRecord): Promise<IProjectRetirementReceipt> {
    if (record.personId !== proof.personId
      || (proof.kind !== 'session' && (record.credentialKey !== await this.#key || JSON.stringify(record.originalProof) !== JSON.stringify(proof)))) {
      throw new IdentityError('FORBIDDEN');
    }
    if (this.confirm.trim().toLowerCase() !== record.subdomain) throw new PlatformControlFailure('CONFIRMATION_MISMATCH');
    return { id: record.id, projectId: record.projectId, subdomain: record.subdomain, retiredAtMs: record.retiredAtMs, repeated: true };
  }

  /** Eligibility only for a generic BUSY refusal; never a successful site.remove authorization. */
  private async pendingPreflight(proof: IAccessProof): Promise<void> {
    const sessions = new SqlIdentitySessions(this.config.database);
    const identity = await this.#actor.io(() => new CurrentIdentity(sessions, sessions).read(proof));
    const state = await this.#actor.io(() => new SqlRegistry(this.config.database).roleState(this.projectId, [proof.personId]));
    if (!state || !state.humanIds.includes(proof.personId) || !state.members.some((one) => one.userId === proof.personId)) throw new IdentityError('FORBIDDEN');
    const policy = new AccessPolicy(this.projectId, []);
    let may = [{ projectId: this.projectId, permission: 'site.remove', scopeId: '*' }];
    for (const grant of identity.grants) may = policy.intersect({ may }, GrantCeilings.current(grant.ceiling, this.projectId, [], [{ name: 'site.remove', target: 'project' }]));
    if (!policy.can({ may }, 'site.remove', '*')) throw new IdentityError('FORBIDDEN');
  }

  private async logBusy(project: IProjectRecord): Promise<void> {
    const reasons = await this.#store.busyReasons(project.id).catch(() => null);
    logTelemetry('warn', 'project.retirement.busy', { projectId: project.id, ready: project.ready, ...(reasons ?? {}) });
  }

  private async authorizeRetirementCheck(project: IProjectRecord, proof: IAccessProof): Promise<IResourceAuthorityCheck> {
    const send: typeof fetch = async (input, init) => {
      const response = await this.#actor.io(() => this.config.fetch(input, init));
      await this.#actor.identity();
      return response;
    };
    const permissions = new ProjectPermissionCatalogues(send, Date.now, 0);
    try {
      const runtime = await this.#actor.io(() => rootResourceRuntime({ ...this.config, permissions }, project.id, this.#token));
      const result = await this.#actor.io(() => runtime.current.readForMutation(proof, project.id));
      if (!new AccessPolicy(project.id, result.current.scopeIds).can(result.current, 'site.remove', '*')) throw new IdentityError('FORBIDDEN');
      await this.#actor.identity();
      return {
        proof,
        catalogue: result.catalogue,
        accessRevision: result.current.accessRevision,
        checkedAtMs: result.current.checkedAtMs,
        decisionDeadlineMs: result.current.expiresAtMs,
        sourceDeadlineMs: result.sourceExpiresAtMs,
        cacheable: result.current.cacheable,
        ceilingDigest: await ProjectCataloguePolicy.hash(JSON.stringify(result.current.may)),
        sourcePolicy: { slot: 'platform', ...this.source.seal },
      };
    } catch (error) {
      await this.#actor.identity();
      if (await this.#actor.io(() => this.#store.busy(project.id))) {
        await this.logBusy(project);
        throw new PlatformControlFailure('BUSY');
      }
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  private async ensureProjectIdle(project: IProjectRecord, proof: IAccessProof): Promise<void> {
    if (project.ready !== true) {
      await this.logBusy(project);
      throw new PlatformControlFailure('BUSY');
    }
    if (!await this.#actor.io(() => this.#store.busy(project.id))) return;
    // Membership alone cannot authorize recovery. Retirement obtains a fresh check after it.
    await this.authorizeRetirementCheck(project, proof);
    const reconciler = new SqlResourceReconciler(this.config.database);
    const scope = { projectId: project.id };
    // Cleanup is best effort. Only the complete idle guard can clear a BUSY refusal.
    await this.#actor.io(() => reconciler.abandonStaleCreations(scope).catch(() => 0));
    await this.#actor.io(() => reconciler.reconcileExpiredServiceAttempts(scope).catch(() => null));
    await this.#actor.io(() => reconciler.settleEmptyReleases(project.id).catch(() => 0));
    if (await this.#actor.io(() => this.#store.busy(project.id))) {
      await this.logBusy(project);
      throw new PlatformControlFailure('BUSY');
    }
  }

  async retire(): Promise<IProjectRetirementReceipt> {
    const selected = await this.#actor.identity();
    const old = await this.#actor.io(() => this.#store.read(this.projectId));
    if (old) return this.historical(selected.proof, old);
    const registry = new SqlRegistry(this.config.database);
    const project = await this.#actor.io(() => registry.byId(this.projectId));
    const template = await this.#actor.io(() => registry.bySubdomain(this.config.templateSubdomain));
    if (!template) throw new IdentityError('INVALID_CONFIG');
    if (!project || project.status !== 'active') throw new IdentityError('FORBIDDEN');
    if (isProtectedProject(project, this.config) || project.id === template.id) throw new PlatformControlFailure('PROJECT_PROTECTED');
    if (this.confirm.trim().toLowerCase() !== project.subdomain) throw new PlatformControlFailure('CONFIRMATION_MISMATCH');
    await this.pendingPreflight(selected.proof);
    await this.ensureProjectIdle(project, selected.proof);
    const check = await this.authorizeRetirementCheck(project, selected.proof);
    const credentialKey = await this.#key;
    const digest = await ProjectCataloguePolicy.hash(JSON.stringify([project.id, project.subdomain]));
    const result = await this.#actor.io(() => this.#store.retire({
      id: crypto.randomUUID(), nonce: crypto.randomUUID(), project, check, credentialKey, digest,
      cabinetProjectId: this.config.cabinetProjectId, templateProjectId: template.id,
    }));
    if (!result.ok) {
      const recorded = await this.#actor.io(() => this.#store.read(project.id));
      if (recorded) return this.historical(selected.proof, recorded);
      if (result.code === 'BUSY') await this.logBusy(project);
      throw new PlatformControlFailure(result.code);
    }
    schedulePurge(this.config, project.id);
    return result.receipt;
  }
}

export async function rootProjectRetirement(
  ...args: [projectId: string, originalPass: string, confirm: string, config: IRootProjectRetirementRuntime, source: IRootSourceAdmission]
): Promise<void> {
  const [projectId, originalPass, confirm, config, source] = args;
  await new RootProjectRetirement(originalPass, projectId, confirm, config, source).retire();
}

export function newRootRetirement(
  ...args: [originalPass: string, project: IProjectRecord, confirm: string, source: IRootSourceAdmission, config: IRootProjectRetirementRuntime]
): Promise<void> {
  const [originalPass, project, confirm, source, config] = args;
  return rootProjectRetirement(project.id, originalPass, confirm, config, source);
}
