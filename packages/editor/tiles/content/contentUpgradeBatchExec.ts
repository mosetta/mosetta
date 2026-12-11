import { ContentRepository, ManagedContentSnapshot } from '@mosetta/content';
import type { IContentMeta, IContentMutationPort, IContentMutationTarget, IContentTransport, TContentKind } from '@mosetta/content';
import { Errors } from '@mosetta/core';
import type { ISiteOfCall } from '@mosetta/server-action/core';
import { applyUpgradeToTree, planBatchRollback } from '../../src/upgrades/upgrades';
import type {
  ICurrentEntityRollbackState,
  IRollbackEntityPlan,
  IUpgradeBatch,
  IUpgradeBatchEntry,
  IUpgradeEntityPlan,
  IUpgradePlan,
} from '../../src/upgrades/upgrades';
import { editedFormOf, storedFormOf } from './contentBase';
import { callUpgradeBatchCommand } from './contentUpgradeRunner';
import type { IEntityMetaAndTarget } from './contentUpgradeRunner';
import type { IRollbackUpgradeResult } from './contentUpgradeTokens';

interface IApplySingleEntityOptions {
  readonly entity: IUpgradeEntityPlan;
  readonly palette: string;
  readonly info: IEntityMetaAndTarget | undefined;
  readonly repo: ContentRepository;
  readonly mutations: IContentMutationPort;
  readonly publish: boolean;
  readonly canEdit: (meta: IContentMeta) => boolean;
  readonly canPublish: (meta: IContentMeta) => boolean;
}

async function applySingleEntity(opts: IApplySingleEntityOptions): Promise<IUpgradeBatchEntry> {
  const { entity, info } = opts;
  if (!info || !opts.canEdit(info.meta) || (opts.publish && !opts.canPublish(info.meta))) {
    return {
      kind: entity.kind,
      name: entity.name,
      prevLiveRev: entity.liveRev,
      newLiveRev: null,
      draftId: null,
      status: 'failed',
      light: entity.light,
      nodeCount: entity.nodes.length,
      error: opts.publish ? 'Missing content.edit or content.publish permission' : 'Missing content.edit permission',
    };
  }
  try {
    const loaded = await opts.repo.load(entity.kind, entity.name);
    const edited = editedFormOf(entity.kind, loaded.doc);
    const updated = { ...edited, ...applyUpgradeToTree(edited, opts.palette, entity.nodes) };
    const forked = await opts.mutations.fork({ target: info.target, source: { document: storedFormOf(entity.kind, updated) } });
    if (!forked.ok) {
      return {
        kind: entity.kind,
        name: entity.name,
        prevLiveRev: entity.liveRev,
        newLiveRev: null,
        draftId: null,
        status: 'failed',
        light: entity.light,
        nodeCount: entity.nodes.length,
        error: `Fork refused (${forked.code})`,
      };
    }
    let newLiveRev: number | null = null;
    if (opts.publish) {
      const pub = await opts.mutations.publish({ target: info.target, draftId: forked.draftId });
      if (!pub.ok) {
        return {
          kind: entity.kind,
          name: entity.name,
          prevLiveRev: entity.liveRev,
          newLiveRev: null,
          draftId: forked.draftId,
          status: 'failed',
          light: entity.light,
          nodeCount: entity.nodes.length,
          error: `Publish refused (${pub.code})`,
        };
      }
      newLiveRev = pub.live;
    }
    return {
      kind: entity.kind,
      name: entity.name,
      prevLiveRev: entity.liveRev,
      newLiveRev,
      draftId: forked.draftId,
      status: 'applied',
      light: entity.light,
      nodeCount: entity.nodes.length,
    };
  } catch (caught) {
    // fallback: partial entity failure is recorded in the batch without aborting remaining entities
    return {
      kind: entity.kind,
      name: entity.name,
      prevLiveRev: entity.liveRev,
      newLiveRev: null,
      draftId: null,
      status: 'failed',
      light: entity.light,
      nodeCount: entity.nodes.length,
      error: Errors.toError(caught).message,
    };
  }
}

/** Applies a planned upgrade batch (drafts by default, optional publish) and records batch history. */
export async function applyPlannedUpgradeBatch(options: {
  readonly plan: IUpgradePlan;
  readonly infoByKey: ReadonlyMap<string, IEntityMetaAndTarget>;
  readonly transport: IContentTransport;
  readonly mutations: IContentMutationPort;
  readonly site: ISiteOfCall;
  readonly selectedKeys: ReadonlySet<string>;
  readonly publish: boolean;
  readonly canEdit: (meta: IContentMeta) => boolean;
  readonly canPublish: (meta: IContentMeta) => boolean;
}): Promise<IUpgradeBatch> {
  const snapshot = new ManagedContentSnapshot(options.transport);
  const repo = new ContentRepository(snapshot);
  const entries: IUpgradeBatchEntry[] = [];
  const batchId = `upg_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

  for (const entity of options.plan.entities) {
    const key = `${entity.kind}/${entity.name}`;
    if (!options.selectedKeys.has(key) || entity.light === 'red' || entity.locked) {
      entries.push({
        kind: entity.kind,
        name: entity.name,
        prevLiveRev: entity.liveRev,
        newLiveRev: null,
        draftId: null,
        status: 'skipped',
        light: entity.light,
        nodeCount: entity.nodes.length,
        ...(entity.reason ? { error: entity.reason } : {}),
      });
      continue;
    }
    entries.push(await applySingleEntity({
      entity,
      palette: options.plan.palette,
      info: options.infoByKey.get(key),
      repo,
      mutations: options.mutations,
      publish: options.publish,
      canEdit: options.canEdit,
      canPublish: options.canPublish,
    }));
  }

  const createdAtMs = Date.now();
  const saved = await callUpgradeBatchCommand<{ readonly ok: boolean; readonly batch?: IUpgradeBatch }>(
    options.site,
    'upgradeBatchRecord',
    {
      batchId,
      palette: options.plan.palette,
      toVersion: options.plan.toVersion,
      mode: options.publish ? 'publish' : 'draft',
      createdAtMs,
      entries,
    },
  );
  return saved.batch ?? {
    batchId,
    palette: options.plan.palette,
    toVersion: options.plan.toVersion,
    mode: options.publish ? 'publish' : 'draft',
    createdBy: null,
    createdAtMs,
    rolledBackAtMs: null,
    summary: {
      applied: entries.filter((e) => e.status === 'applied').length,
      skipped: entries.filter((e) => e.status === 'skipped').length,
      failed: entries.filter((e) => e.status === 'failed').length,
    },
    entries,
  };
}

async function restoreOneEntity(options: {
  readonly mode: 'draft' | 'publish';
  readonly entity: IRollbackEntityPlan;
  readonly target: IContentMutationTarget;
  readonly repo: ContentRepository;
  readonly mutations: IContentMutationPort;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  const { mode, entity, target, repo, mutations } = options;
  if (mode === 'draft' && entity.draftId) {
    const res = await mutations.discard({ target, draftId: entity.draftId });
    return res.ok ? { ok: true } : { ok: false, error: `Discard refused (${res.code})` };
  }
  if (mode === 'publish' && entity.prevLiveRev !== null) {
    const previous = await repo.load(entity.kind, entity.name, entity.prevLiveRev);
    const forked = await mutations.fork({ target, source: { document: previous.doc } });
    if (!forked.ok) return { ok: false, error: `Fork refused (${forked.code})` };
    const pub = await mutations.publish({ target, draftId: forked.draftId });
    return pub.ok ? { ok: true } : { ok: false, error: `Publish refused (${pub.code})` };
  }
  return { ok: false, error: 'Nothing to restore for entity' };
}

async function collectCurrentRollbackStates(
  transport: IContentTransport,
  batch: IUpgradeBatch,
): Promise<{
  readonly repo: ContentRepository;
  readonly infoByKey: Map<string, IEntityMetaAndTarget>;
  readonly states: Map<string, ICurrentEntityRollbackState>;
}> {
  const snapshot = new ManagedContentSnapshot(transport);
  const repo = new ContentRepository(snapshot);
  const [pages, prefabs] = await Promise.all([repo.list('pages'), repo.list('prefabs')]);
  const infoByKey = new Map<string, IEntityMetaAndTarget>();
  const states = new Map<string, ICurrentEntityRollbackState>();
  const all = [
    ...pages.map((p) => ({ kind: 'pages' as const, item: p })),
    ...prefabs.map((p) => ({ kind: 'prefabs' as const, item: p })),
  ];
  for (const { kind, item } of all) {
    const key = `${kind}/${item.name}`;
    const target = snapshot.target(kind, item.name);
    if (target) infoByKey.set(key, { meta: item.meta, target });
    const entry = batch.entries.find((e) => e.kind === kind && e.name === item.name);
    const matchingDraft = entry?.draftId ? item.drafts.find((d) => d.id === entry.draftId) : undefined;
    states.set(key, {
      kind,
      name: item.name,
      exists: true,
      currentLiveRev: item.meta.live,
      draftSeq: matchingDraft ? matchingDraft.seq : null,
    });
  }
  return { repo, infoByKey, states };
}

/** Runs dry-run or real rollback of a recorded upgrade batch without clobbering newer edits unless forced. */
export async function executeRollbackUpgradeBatch(options: {
  readonly batch: IUpgradeBatch;
  readonly transport: IContentTransport;
  readonly mutations: IContentMutationPort;
  readonly site: ISiteOfCall;
  readonly dryRun: boolean;
  readonly force: boolean;
  readonly canEdit: (meta: IContentMeta) => boolean;
  readonly canPublish: (meta: IContentMeta) => boolean;
}): Promise<IRollbackUpgradeResult> {
  const { repo, infoByKey, states } = await collectCurrentRollbackStates(options.transport, options.batch);
  const plan = planBatchRollback(options.batch, states);
  if (options.dryRun) {
    return { dryRun: true, plan, restored: [], skipped: plan.entities, failed: [] };
  }

  const restored: IRollbackEntityPlan[] = [];
  const skipped: IRollbackEntityPlan[] = [];
  const failed: { readonly kind: TContentKind; readonly name: string; readonly error: string }[] = [];

  for (const entity of plan.entities) {
    const eligible = entity.status === 'ready' || (options.force && entity.status === 'modified_since_upgrade');
    if (!eligible) {
      skipped.push(entity);
      continue;
    }
    const info = infoByKey.get(`${entity.kind}/${entity.name}`);
    if (!info || !options.canEdit(info.meta) || (options.batch.mode === 'publish' && !options.canPublish(info.meta))) {
      failed.push({ kind: entity.kind, name: entity.name, error: 'Missing permission to rollback entity' });
      continue;
    }
    try {
      const outcome = await restoreOneEntity({
        mode: options.batch.mode,
        entity,
        target: info.target,
        repo,
        mutations: options.mutations,
      });
      if (outcome.ok) restored.push(entity);
      else failed.push({ kind: entity.kind, name: entity.name, error: outcome.error });
    } catch (caught) {
      // fallback: partial rollback error is collected per entity
      failed.push({ kind: entity.kind, name: entity.name, error: Errors.toError(caught).message });
    }
  }

  if (restored.length > 0 && failed.length === 0) {
    await callUpgradeBatchCommand(options.site, 'upgradeBatchMarkRolledBack', {
      batchId: options.batch.batchId,
      atMs: Date.now(),
    });
  }
  return { dryRun: false, plan, restored, skipped, failed };
}
