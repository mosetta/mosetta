import { IdentityError } from '@mosetta/identity';
import { AccessPolicy, COMMON_SCOPE } from '@mosetta/server-action/access';
import type { IProjectAllowance } from '@mosetta/server-action/access';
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

type TCallerAccess = { readonly may: readonly IProjectAllowance[] };

const VALID_KINDS = new Set(['pages', 'prefabs']);
const VALID_STATUSES = new Set(['applied', 'skipped', 'failed']);
const VALID_LIGHTS = new Set(['green', 'yellow', 'red']);
const MAX_BATCH_ENTRIES = 500;
const MAX_ID_LEN = 128;
const MAX_VERSION_LEN = 64;
const MAX_ERROR_LEN = 512;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isBoundedString(value: unknown, maxLen: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLen;
}

function parseEntryOptionalError(raw: Record<string, unknown>): { readonly error?: string } {
  if (raw.error === undefined) return {};
  if (typeof raw.error !== 'string' || raw.error.length > MAX_ERROR_LEN) {
    throw new IdentityError('INVALID_REQUEST');
  }
  return { error: raw.error };
}

function parseEntryDraftId(raw: Record<string, unknown>): string | null {
  if (raw.draftId === undefined || raw.draftId === null) return null;
  if (!isBoundedString(raw.draftId, MAX_ID_LEN)) throw new IdentityError('INVALID_REQUEST');
  return raw.draftId;
}

function parseEntry(raw: unknown): IUpgradeBatchEntryRecord {
  if (!isPlainRecord(raw)) throw new IdentityError('INVALID_REQUEST');
  const validCore = typeof raw.kind === 'string' && VALID_KINDS.has(raw.kind)
    && typeof raw.status === 'string' && VALID_STATUSES.has(raw.status)
    && typeof raw.light === 'string' && VALID_LIGHTS.has(raw.light)
    && isBoundedString(raw.name, MAX_ID_LEN);
  if (!validCore) throw new IdentityError('INVALID_REQUEST');
  return {
    kind: raw.kind as IUpgradeBatchEntryRecord['kind'],
    name: raw.name as string,
    prevLiveRev: typeof raw.prevLiveRev === 'number' ? raw.prevLiveRev : null,
    newLiveRev: typeof raw.newLiveRev === 'number' ? raw.newLiveRev : null,
    draftId: parseEntryDraftId(raw),
    status: raw.status as IUpgradeBatchEntryRecord['status'],
    light: raw.light as IUpgradeBatchEntryRecord['light'],
    nodeCount: typeof raw.nodeCount === 'number' ? raw.nodeCount : 0,
    ...parseEntryOptionalError(raw),
  };
}

function parseRecordInput(input: Record<string, unknown>, createdBy: string | null): IUpgradeBatchRecord {
  const mode: TUpgradeBatchMode | null = input.mode === 'draft' || input.mode === 'publish' ? input.mode : null;
  const validMeta = mode !== null
    && isBoundedString(input.batchId, MAX_ID_LEN)
    && isBoundedString(input.palette, MAX_ID_LEN)
    && isBoundedString(input.toVersion, MAX_VERSION_LEN)
    && Array.isArray(input.entries)
    && input.entries.length <= MAX_BATCH_ENTRIES;
  if (!validMeta) throw new IdentityError('INVALID_REQUEST');
  const entries = (input.entries as unknown[]).map(parseEntry);
  const applied = entries.filter((e) => e.status === 'applied').length;
  const skipped = entries.filter((e) => e.status === 'skipped').length;
  const failed = entries.filter((e) => e.status === 'failed').length;
  return {
    batchId: input.batchId as string,
    palette: input.palette as string,
    toVersion: input.toVersion as string,
    mode,
    createdBy,
    createdAtMs: typeof input.createdAtMs === 'number' ? input.createdAtMs : Date.now(),
    rolledBackAtMs: null,
    summary: { applied, skipped, failed },
    entries,
  };
}

function parseBatchId(input: Record<string, unknown>): string {
  if (!isBoundedString(input.batchId, MAX_ID_LEN)) {
    throw new IdentityError('INVALID_REQUEST');
  }
  return input.batchId;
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
        ? options.input.palette.trim().slice(0, MAX_ID_LEN)
        : undefined;
      const limit = typeof options.input.limit === 'number' ? options.input.limit : 20;
      const batches = await store.list(options.projectId, { palette, limit });
      return { ok: true, batches };
    }
    case 'upgradeBatchGet': {
      const batchId = parseBatchId(options.input);
      const batch = await store.get(options.projectId, batchId);
      if (!batch) return { ok: false, code: 'NOT_FOUND' };
      return { ok: true, batch };
    }
    case 'upgradeBatchMarkRolledBack': {
      const batchId = parseBatchId(options.input);
      const atMs = typeof options.input.atMs === 'number' ? options.input.atMs : Date.now();
      const updated = await store.markRolledBack(options.projectId, batchId, atMs);
      return { ok: true, updated, rolledBackAtMs: atMs };
    }
  }
}

async function resolveEntryScopes(
  database: ISqlDatabase,
  projectId: string,
  entries: readonly IUpgradeBatchEntryRecord[],
): Promise<ReadonlySet<string>> {
  const scopes = new Set<string>([COMMON_SCOPE]);
  if (!entries.length) return scopes;
  const lookupKeys = [...new Set(entries.map((entry) => `${entry.kind}/${entry.name}`))];
  const { results } = await database.prepare(
    `SELECT lookup_key, scope_id
       FROM resource_ownership
      WHERE project_id = ? AND state = 'live' AND kind IN ('pages', 'prefabs')
        AND lookup_key IN (SELECT value FROM json_each(?))`,
  ).bind(projectId, JSON.stringify(lookupKeys)).all<{ lookup_key: string; scope_id: string }>();
  for (const row of results ?? []) {
    if (row.scope_id) scopes.add(row.scope_id);
  }
  return scopes;
}

function canOnAllScopes(
  policy: AccessPolicy,
  access: TCallerAccess,
  options: { readonly permission: string; readonly scopes: ReadonlySet<string> },
): boolean {
  for (const scopeId of options.scopes) {
    if (!policy.can(access, options.permission, scopeId)) return false;
  }
  return true;
}

function assertWritePermissions(
  policy: AccessPolicy,
  access: TCallerAccess,
  options: { readonly mode: TUpgradeBatchMode; readonly scopes: ReadonlySet<string> },
): void {
  if (!canOnAllScopes(policy, access, { permission: 'content.edit', scopes: options.scopes })) {
    throw new IdentityError('FORBIDDEN');
  }
  if (options.mode === 'publish' && !canOnAllScopes(policy, access, { permission: 'content.publish', scopes: options.scopes })) {
    throw new IdentityError('FORBIDDEN');
  }
}

interface IAuthorizedBatchContext {
  readonly database: ISqlDatabase;
  readonly store: SqlUpgradeBatchStore;
  readonly projectId: string;
  readonly policy: AccessPolicy;
  readonly access: TCallerAccess;
  readonly input: Record<string, unknown>;
  readonly actorSub: string | null;
}

async function authorizeBatchRecord(ctx: IAuthorizedBatchContext): Promise<unknown> {
  const record = parseRecordInput(ctx.input, ctx.actorSub);
  const scopes = await resolveEntryScopes(ctx.database, ctx.projectId, record.entries);
  assertWritePermissions(ctx.policy, ctx.access, { mode: record.mode, scopes });
  await ctx.store.record(ctx.projectId, record);
  return { ok: true, batch: record };
}

async function authorizeBatchMarkRolledBack(ctx: IAuthorizedBatchContext): Promise<unknown> {
  const batchId = parseBatchId(ctx.input);
  if (!ctx.policy.can(ctx.access, 'content.edit', COMMON_SCOPE)) throw new IdentityError('FORBIDDEN');
  const existing = await ctx.store.get(ctx.projectId, batchId);
  const atMs = typeof ctx.input.atMs === 'number' ? ctx.input.atMs : Date.now();
  if (!existing) {
    if (!ctx.policy.can(ctx.access, 'content.publish', COMMON_SCOPE)) throw new IdentityError('FORBIDDEN');
    return { ok: true, updated: false, rolledBackAtMs: atMs };
  }
  const scopes = await resolveEntryScopes(ctx.database, ctx.projectId, existing.entries);
  assertWritePermissions(ctx.policy, ctx.access, { mode: existing.mode, scopes });
  const updated = await ctx.store.markRolledBack(ctx.projectId, batchId, atMs);
  return { ok: true, updated, rolledBackAtMs: atMs };
}

async function authorizeBatchGet(ctx: IAuthorizedBatchContext): Promise<unknown> {
  const batchId = parseBatchId(ctx.input);
  const batch = await ctx.store.get(ctx.projectId, batchId);
  if (!batch) return { ok: false, code: 'NOT_FOUND' };
  const scopes = await resolveEntryScopes(ctx.database, ctx.projectId, batch.entries);
  if (!canOnAllScopes(ctx.policy, ctx.access, { permission: 'content.read', scopes })) {
    throw new IdentityError('FORBIDDEN');
  }
  return { ok: true, batch };
}

async function authorizeBatchList(ctx: IAuthorizedBatchContext): Promise<unknown> {
  const palette = typeof ctx.input.palette === 'string' && ctx.input.palette.trim()
    ? ctx.input.palette.trim().slice(0, MAX_ID_LEN)
    : undefined;
  const limit = typeof ctx.input.limit === 'number' ? ctx.input.limit : 20;
  const listed = await ctx.store.list(ctx.projectId, { palette, limit });
  const visible: IUpgradeBatchRecord[] = [];
  for (const batch of listed) {
    const scopes = await resolveEntryScopes(ctx.database, ctx.projectId, batch.entries);
    if (canOnAllScopes(ctx.policy, ctx.access, { permission: 'content.read', scopes })) {
      visible.push(batch);
    }
  }
  return { ok: true, batches: visible };
}

/** Verifies pass, source policy, and live scope-aware project permissions before running an upgrade-batch SQL command. */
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
  const access = await runtime.current.read(verified, options.actualProjectId, { fresh: true });
  const ctx: IAuthorizedBatchContext = {
    database: config.database,
    store: new SqlUpgradeBatchStore(config.database),
    projectId: options.actualProjectId,
    policy: new AccessPolicy(options.actualProjectId, access.scopeIds),
    access,
    input: options.command.input,
    actorSub: verified.personId ?? null,
  };
  switch (options.command.action) {
    case 'upgradeBatchRecord':
      return authorizeBatchRecord(ctx);
    case 'upgradeBatchMarkRolledBack':
      return authorizeBatchMarkRolledBack(ctx);
    case 'upgradeBatchGet':
      if (!ctx.policy.can(access, 'content.read', COMMON_SCOPE)) throw new IdentityError('FORBIDDEN');
      return authorizeBatchGet(ctx);
    case 'upgradeBatchList':
      if (!ctx.policy.can(access, 'content.read', COMMON_SCOPE)) throw new IdentityError('FORBIDDEN');
      return authorizeBatchList(ctx);
  }
}
