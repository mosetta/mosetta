import { IdentityError } from '@mosetta/identity';
import { SqlProjectResourceCatalogues, SqlUpgradeBatchStore } from '@mosetta/tenancy';
import type {
  ISqlDatabase,
  IUpgradeBatchEntryRecord,
  IUpgradeBatchRecord,
  TUpgradeBatchMode,
} from '@mosetta/tenancy';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '../../bridges/sourcePolicyPort';
import { rootResourceRuntime } from '../resourceRuntime';
import type { IRootResourceRuntimeConfig } from '../resourceRuntime';

/** Actions for persisting and reading upgrade batches through `RootContentController`. */
export type TUpgradeBatchCommandAction
  = | 'upgradeBatchRecord'
    | 'upgradeBatchList'
    | 'upgradeBatchGet'
    | 'upgradeBatchMarkRolledBack';

export const UPGRADE_BATCH_ACTIONS: ReadonlySet<string> = new Set<TUpgradeBatchCommandAction>([
  'upgradeBatchRecord',
  'upgradeBatchList',
  'upgradeBatchGet',
  'upgradeBatchMarkRolledBack',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const VALID_KINDS = new Set(['pages', 'prefabs']);
const VALID_STATUSES = new Set(['applied', 'skipped', 'failed']);
const VALID_LIGHTS = new Set(['green', 'yellow', 'red']);

function parseEntry(raw: unknown): IUpgradeBatchEntryRecord {
  if (!isPlainRecord(raw)) throw new IdentityError('INVALID_REQUEST');
  if (
    typeof raw.kind !== 'string' || !VALID_KINDS.has(raw.kind)
    || typeof raw.status !== 'string' || !VALID_STATUSES.has(raw.status)
    || typeof raw.light !== 'string' || !VALID_LIGHTS.has(raw.light)
    || typeof raw.name !== 'string' || !raw.name
  ) {
    throw new IdentityError('INVALID_REQUEST');
  }
  return {
    kind: raw.kind as IUpgradeBatchEntryRecord['kind'],
    name: raw.name,
    prevLiveRev: typeof raw.prevLiveRev === 'number' ? raw.prevLiveRev : null,
    newLiveRev: typeof raw.newLiveRev === 'number' ? raw.newLiveRev : null,
    draftId: typeof raw.draftId === 'string' ? raw.draftId : null,
    status: raw.status as IUpgradeBatchEntryRecord['status'],
    light: raw.light as IUpgradeBatchEntryRecord['light'],
    nodeCount: typeof raw.nodeCount === 'number' ? raw.nodeCount : 0,
    ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
  };
}

function parseRecordInput(input: Record<string, unknown>, createdBy: string | null): IUpgradeBatchRecord {
  const mode: TUpgradeBatchMode | null = input.mode === 'draft' || input.mode === 'publish' ? input.mode : null;
  if (
    !mode
    || typeof input.batchId !== 'string' || !input.batchId
    || typeof input.palette !== 'string' || !input.palette
    || typeof input.toVersion !== 'string' || !input.toVersion
    || !Array.isArray(input.entries)
  ) {
    throw new IdentityError('INVALID_REQUEST');
  }
  const entries = input.entries.map(parseEntry);
  const applied = entries.filter((e) => e.status === 'applied').length;
  const skipped = entries.filter((e) => e.status === 'skipped').length;
  const failed = entries.filter((e) => e.status === 'failed').length;
  return {
    batchId: input.batchId,
    palette: input.palette,
    toVersion: input.toVersion,
    mode,
    createdBy,
    createdAtMs: typeof input.createdAtMs === 'number' ? input.createdAtMs : Date.now(),
    rolledBackAtMs: null,
    summary: { applied, skipped, failed },
    entries,
  };
}

/** Dispatches authorized upgrade-batch persistence commands against `SqlUpgradeBatchStore`. */
export async function executeUpgradeBatchCommand(options: {
  readonly database: ISqlDatabase;
  readonly projectId: string;
  readonly action: TUpgradeBatchCommandAction;
  readonly input: Record<string, unknown>;
  readonly actorSub: string | null;
}): Promise<unknown> {
  const store = new SqlUpgradeBatchStore(options.database);
  switch (options.action) {
    case 'upgradeBatchRecord': {
      const record = parseRecordInput(options.input, options.actorSub);
      await store.record(options.projectId, record);
      return { ok: true, batch: record };
    }
    case 'upgradeBatchList': {
      const palette = typeof options.input.palette === 'string' && options.input.palette.trim()
        ? options.input.palette.trim()
        : undefined;
      const limit = typeof options.input.limit === 'number' ? options.input.limit : 20;
      const batches = await store.list(options.projectId, { palette, limit });
      return { ok: true, batches };
    }
    case 'upgradeBatchGet': {
      if (typeof options.input.batchId !== 'string' || !options.input.batchId) {
        throw new IdentityError('INVALID_REQUEST');
      }
      const batch = await store.get(options.projectId, options.input.batchId);
      if (!batch) return { ok: false, code: 'NOT_FOUND' };
      return { ok: true, batch };
    }
    case 'upgradeBatchMarkRolledBack': {
      if (typeof options.input.batchId !== 'string' || !options.input.batchId) {
        throw new IdentityError('INVALID_REQUEST');
      }
      const atMs = typeof options.input.atMs === 'number' ? options.input.atMs : Date.now();
      const updated = await store.markRolledBack(options.projectId, options.input.batchId, atMs);
      return { ok: true, updated, rolledBackAtMs: atMs };
    }
  }
}

function requiredPermissionFor(action: TUpgradeBatchCommandAction): string {
  return action === 'upgradeBatchList' || action === 'upgradeBatchGet' ? 'content.read' : 'content.edit';
}

/** Verifies pass, source policy, and live project permission before running an upgrade-batch SQL command. */
export async function handleAuthorizedUpgradeBatchCommand(
  config: IRootResourceRuntimeConfig & { readonly sourcePolicy?: IRootSourcePolicyPort | null },
  options: {
    readonly projectId: string;
    readonly actualProjectId: string;
    readonly originalPass: string;
    readonly command: { readonly action: TUpgradeBatchCommandAction; readonly input: Record<string, unknown> };
    readonly bound?: IRootSourceAdmission;
  },
): Promise<unknown> {
  if (options.actualProjectId !== options.projectId) throw new IdentityError('INVALID_CONFIG');
  const verified = await config.verifier.verify(options.originalPass);
  if (options.bound) {
    if (options.bound.slot !== 'content' || !config.sourcePolicy) throw new IdentityError('FORBIDDEN');
    await config.sourcePolicy.check(options.bound);
  }
  const source = await new SqlProjectResourceCatalogues(config.database).source(options.actualProjectId);
  if (source.project.status !== 'active' || source.project.ready !== true) throw new IdentityError('FORBIDDEN');
  const runtime = await rootResourceRuntime(config, options.actualProjectId, options.originalPass, {
    reuseMaterializedSnapshot: true,
  });
  const requiredPerm = requiredPermissionFor(options.command.action);
  const access = await runtime.current.read(verified, options.actualProjectId, { fresh: true });
  const allowed = access.may.some((grant) => grant.permission === requiredPerm || grant.permission === '*');
  if (!allowed) throw new IdentityError('FORBIDDEN');
  return executeUpgradeBatchCommand({
    database: config.database,
    projectId: options.actualProjectId,
    action: options.command.action,
    input: options.command.input,
    actorSub: verified.personId ?? null,
  });
}
