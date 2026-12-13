import {
  CONTENT_MUTATIONS_TOKEN,
  CONTENT_REPOSITORY_TOKEN,
  CONTENT_TRANSPORT_TOKEN,
  ContentError,
  ContentRepository,
} from '@mosetta/content';
import type { IContentMeta, IContentMutationPort, IContentTransport, TContentKind, TContentSchemas } from '@mosetta/content';
import { DiService, SingleDiToken } from '@mosetta/di';
import { ProjectAccess } from '@mosetta/server-action/access';
import type { AccessPolicy } from '@mosetta/server-action/access';
import type { ICaller, ISiteOfCall } from '@mosetta/server-action/core';
import { DiInject, DiServerAction, ICreateSchema, SITE_TOKEN } from '@mosetta/server-action/server';
import type { IServerActionAccess } from '@mosetta/server-action/server';
import type { ZodType } from 'zod';
import type { IUpgradeBatch, IUpgradePlan } from '../../src/upgrades/upgrades';
import {
  CATALOG_TOKEN,
  CatalogService,
  CONTENT_EDIT,
  CONTENT_PUBLISH,
  CONTENT_READ,
  ContentAction,
} from './contentBase';
import { applyPlannedUpgradeBatch, executeRollbackUpgradeBatch } from './contentUpgradeBatchExec';
import { buildUpgradePlan, callUpgradeBatchCommand, managedUpgradeCommand } from './contentUpgradeRunner';
import {
  applyPaletteUpgradeToken,
  listUpgradeBatchesToken,
  planPaletteUpgradeToken,
  rollbackUpgradeBatchToken,
} from './contentUpgradeTokens';
import type {
  IApplyUpgradeInput,
  IListUpgradeBatchesInput,
  IPlanUpgradeInput,
  IRollbackUpgradeInput,
  IRollbackUpgradeResult,
} from './contentUpgradeTokens';

const PALETTE_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const ENTITY_NAME_RE = /^[a-z][A-Za-z0-9]*$/;
const BATCH_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;

export const UPGRADE_SERVICE_TOKEN = new SingleDiToken<UpgradeDependenciesService>('@mosetta/editor/upgradeService');

/** Groups transport, mutation port, and catalog dependencies for mass upgrade server actions. */
@DiService(UPGRADE_SERVICE_TOKEN)
export class UpgradeDependenciesService {
  constructor(
    @DiInject(CONTENT_TRANSPORT_TOKEN) readonly transport: IContentTransport,
    @DiInject(CONTENT_MUTATIONS_TOKEN) readonly mutations: IContentMutationPort,
    @DiInject(CATALOG_TOKEN) readonly catalog: CatalogService,
  ) {}
}

interface ICallerAccessState {
  readonly policy: AccessPolicy;
  readonly caller: ICaller;
}

abstract class UpgradeActionBase<TIn extends {}, TOut extends {}> extends ContentAction<TIn, TOut> {
  protected callerState: ICallerAccessState | null = null;

  protected requiresEdit = false;

  override authorize(access: IServerActionAccess<TIn>): Promise<boolean | Response> {
    const policy = ProjectAccess.of(access.request);
    if (!policy || !access.caller) return Promise.resolve(false);
    this.callerState = { policy, caller: access.caller };
    const perm = this.requiresEdit ? CONTENT_EDIT : CONTENT_READ;
    return Promise.resolve(policy.any(access.caller, perm));
  }

  protected canOn(perm: string, meta: IContentMeta): boolean {
    if (!this.callerState) return false;
    return this.callerState.policy.can(this.callerState.caller, perm, meta.scopeId);
  }
}

/**
 * Plans a project-wide mass upgrade for one tile palette, classifying pages and prefabs
 * by traffic light (`green`, `yellow`, `red`) without writing anything.
 *
 * @action-case editor.content.plan-upgrade [auth,validation,happy,error] — Plan mass palette upgrade across pages and prefabs with traffic-light classification
 */
@DiServerAction(planPaletteUpgradeToken, {
  description: 'Compute a read-only mass upgrade plan (green/yellow/red traffic light) for a tile palette across pages and prefabs.',
  tool: { name: 'plan_upgrade' },
  readOnly: true,
  capabilities: ['content.read', 'host.outbound'],
})
export class PlanPaletteUpgradeAction extends UpgradeActionBase<IPlanUpgradeInput, { readonly plan: IUpgradePlan }> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository,
    @DiInject(UPGRADE_SERVICE_TOKEN) private readonly deps: UpgradeDependenciesService,
    @DiInject(SITE_TOKEN) private readonly site: ISiteOfCall,
  ) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: TContentSchemas): ZodType<IPlanUpgradeInput> {
    return builder.object({
      palette: builder.string().regex(PALETTE_RE),
      toVersion: builder.string().regex(VERSION_RE).optional(),
      kinds: builder.array(s.contentKind).min(1).max(2).optional(),
    });
  }

  protected async run(input: IPlanUpgradeInput): Promise<{ readonly plan: IUpgradePlan }> {
    const kinds: readonly TContentKind[] = input.kinds?.length ? input.kinds : ['pages', 'prefabs'];
    const built = await buildUpgradePlan({
      catalog: this.deps.catalog,
      transport: this.deps.transport,
      site: this.site,
      palette: input.palette,
      toVersion: input.toVersion,
      kinds,
      canRead: (meta) => this.canOn(CONTENT_READ, meta),
    });
    if (!built) {
      throw new ContentError('NOT_FOUND', `Palette "${input.palette}"${input.toVersion ? `@${input.toVersion}` : ''} was not found in the site catalog`);
    }
    return { plan: built.plan };
  }
}

/**
 * Applies a mass palette upgrade (creates drafts by default; publishes only when `publish: true`)
 * and records an `Upgrade Batch` snapshot for rollback.
 *
 * @action-case editor.content.apply-upgrade [auth,validation,happy,error] — Apply mass palette upgrade as drafts or published revisions and persist Upgrade Batch
 */
@DiServerAction(applyPaletteUpgradeToken, {
  description: 'Apply a mass tile palette upgrade across selected pages/prefabs (drafts by default; pass publish=true to publish) and record an Upgrade Batch for rollback.',
  tool: { name: 'apply_upgrade' },
  capabilities: ['content.read', 'host.outbound'],
})
export class ApplyPaletteUpgradeAction extends UpgradeActionBase<IApplyUpgradeInput, { readonly batch: IUpgradeBatch; readonly plan: IUpgradePlan }> {
  protected override requiresEdit = true;

  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository,
    @DiInject(UPGRADE_SERVICE_TOKEN) private readonly deps: UpgradeDependenciesService,
    @DiInject(SITE_TOKEN) private readonly site: ISiteOfCall,
  ) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: TContentSchemas): ZodType<IApplyUpgradeInput> {
    return builder.object({
      palette: builder.string().regex(PALETTE_RE),
      toVersion: builder.string().regex(VERSION_RE).optional(),
      entities: builder.array(builder.object({ kind: s.contentKind, name: builder.string().regex(ENTITY_NAME_RE) })).max(500).optional(),
      includeYellow: builder.boolean().optional(),
      publish: builder.boolean().optional(),
    });
  }

  protected async run(input: IApplyUpgradeInput): Promise<{ readonly batch: IUpgradeBatch; readonly plan: IUpgradePlan }> {
    const built = await buildUpgradePlan({
      catalog: this.deps.catalog,
      transport: this.deps.transport,
      site: this.site,
      palette: input.palette,
      toVersion: input.toVersion,
      kinds: ['pages', 'prefabs'],
      canRead: (meta) => this.canOn(CONTENT_READ, meta),
    });
    if (!built) {
      throw new ContentError('NOT_FOUND', `Palette "${input.palette}"${input.toVersion ? `@${input.toVersion}` : ''} was not found in the site catalog`);
    }
    if (input.publish === true && built.plan.managed) {
      const managed = await managedUpgradeCommand(this.site, 'managedReleaseApply', {
        palette: input.palette, version: built.plan.toVersion,
      });
      if (!managed.ok) {
        throw new ContentError('CONFLICT', managed.message ?? managed.code ?? 'Could not update the palette’s managed pages.');
      }
    }
    const selectedKeys = input.entities?.length
      ? new Set(input.entities.map((e) => `${e.kind}/${e.name}`))
      : new Set(
        built.plan.entities
          .filter((e) => e.selectedByDefault || (input.includeYellow === true && e.light === 'yellow'))
          .map((e) => `${e.kind}/${e.name}`),
      );
    const batch = await applyPlannedUpgradeBatch({
      plan: built.plan,
      infoByKey: built.infoByKey,
      transport: this.deps.transport,
      mutations: this.deps.mutations,
      site: this.site,
      selectedKeys,
      publish: input.publish === true,
      canEdit: (meta) => this.canOn(CONTENT_EDIT, meta),
      canPublish: (meta) => this.canOn(CONTENT_PUBLISH, meta),
    });
    return { batch, plan: built.plan };
  }
}

/**
 * Lists recent recorded mass upgrade batches for the project.
 *
 * @action-case editor.content.list-upgrade-batches [auth,validation,happy,error] — List recorded mass upgrade batches for history and rollback
 */
@DiServerAction(listUpgradeBatchesToken, {
  description: 'List recent mass upgrade batches recorded in this project.',
  tool: { name: 'list_upgrade_batches' },
  readOnly: true,
  capabilities: ['host.outbound'],
})
export class ListUpgradeBatchesAction extends UpgradeActionBase<IListUpgradeBatchesInput, { readonly batches: readonly IUpgradeBatch[] }> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository,
    @DiInject(SITE_TOKEN) private readonly site: ISiteOfCall,
  ) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder']): ZodType<IListUpgradeBatchesInput> {
    return builder.object({
      palette: builder.string().regex(PALETTE_RE).optional(),
      limit: builder.number().int().min(1).max(100).optional(),
    });
  }

  protected async run(input: IListUpgradeBatchesInput): Promise<{ readonly batches: readonly IUpgradeBatch[] }> {
    const res = await callUpgradeBatchCommand<{ readonly ok: boolean; readonly batches?: readonly IUpgradeBatch[] }>(
      this.site,
      'upgradeBatchList',
      { ...(input.palette ? { palette: input.palette } : {}), ...(input.limit ? { limit: input.limit } : {}) },
    );
    return { batches: res.batches ?? [] };
  }
}

/**
 * Computes a dry-run rollback plan or executes a batch rollback without clobbering newer edits.
 *
 * @action-case editor.content.rollback-upgrade [auth,validation,happy,error] — Preview or execute rollback of a mass upgrade batch while protecting newer edits
 */
@DiServerAction(rollbackUpgradeBatchToken, {
  description: 'Dry-run or execute rollback of a recorded Upgrade Batch. Protects pages/prefabs modified since the upgrade unless force=true.',
  tool: { name: 'rollback_upgrade' },
  capabilities: ['content.read', 'host.outbound'],
})
export class RollbackUpgradeBatchAction extends UpgradeActionBase<IRollbackUpgradeInput, IRollbackUpgradeResult> {
  protected override requiresEdit = true;

  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository,
    @DiInject(UPGRADE_SERVICE_TOKEN) private readonly deps: UpgradeDependenciesService,
    @DiInject(SITE_TOKEN) private readonly site: ISiteOfCall,
  ) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder']): ZodType<IRollbackUpgradeInput> {
    return builder.object({
      batchId: builder.string().regex(BATCH_ID_RE),
      dryRun: builder.boolean().optional(),
      force: builder.boolean().optional(),
    });
  }

  protected async run(input: IRollbackUpgradeInput): Promise<IRollbackUpgradeResult> {
    const loaded = await callUpgradeBatchCommand<{ readonly ok: boolean; readonly batch?: IUpgradeBatch }>(
      this.site,
      'upgradeBatchGet',
      { batchId: input.batchId },
    );
    if (!loaded.ok || !loaded.batch) {
      throw new ContentError('NOT_FOUND', `Upgrade batch "${input.batchId}" was not found`);
    }
    return executeRollbackUpgradeBatch({
      batch: loaded.batch,
      transport: this.deps.transport,
      mutations: this.deps.mutations,
      site: this.site,
      dryRun: input.dryRun !== false,
      force: input.force === true,
      canEdit: (meta) => this.canOn(CONTENT_EDIT, meta),
      canPublish: (meta) => this.canOn(CONTENT_PUBLISH, meta),
    });
  }
}

export const CONTENT_UPGRADE_ACTIONS = [
  UpgradeDependenciesService,
  PlanPaletteUpgradeAction,
  ApplyPaletteUpgradeAction,
  ListUpgradeBatchesAction,
  RollbackUpgradeBatchAction,
];
