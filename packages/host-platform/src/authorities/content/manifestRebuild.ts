import { CONFIG_PATH, GONE_PREFIX, ICON_PATH, parseGoneKey } from '@mosetta/content/paths';
import { parseContentPath } from '@mosetta/content/policy';
import { rootsEntryOf } from '@mosetta/content/roots';
import { siteIconPointerOf } from '@mosetta/content/siteIcon';
import type { IStoreCapability } from '@mosetta/stores';
import { SqlContentManifest } from '@mosetta/tenancy';
import type { IProjectRecord, ISqlDatabase, ISqlStatement } from '@mosetta/tenancy';
import { putImmutableBlob, syncSiteManifest } from './manifestSync';

export interface IRebuiltProjectSummary {
  readonly id: string;
  readonly subdomain: string;
  readonly pages: number;
  readonly prefabs: number;
  readonly drafts: number;
  readonly revision: number;
}

export interface IRebuildManifestsResult {
  readonly rebuilt: readonly IRebuiltProjectSummary[];
  readonly skipped: readonly string[];
}

interface IProjectRow {
  readonly id: string;
  readonly subdomain: string;
  readonly status: string;
  readonly mode: string;
  readonly storage_bucket: string | null;
  readonly storage_prefix: string;
  readonly created_at: string;
  readonly public_origin: string | null;
  readonly namespace: string;
  readonly disabled_distributions: string;
  readonly ready: number;
}

interface IRebuildEntityContext {
  readonly database: ISqlDatabase;
  readonly store: IStoreCapability;
  readonly projectId: string;
  readonly keys: readonly string[];
  readonly validScopes: ReadonlySet<string>;
  readonly fallbackScope: string;
  readonly nowMs: number;
}

interface IRebuildEntityResult {
  readonly statements: ISqlStatement[];
  readonly kind: 'pages' | 'prefabs';
  readonly draftCount: number;
}

async function readJsonFromStore(store: IStoreCapability, key: string): Promise<unknown> {
  const res = await store.get(key);
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  try {
    return await res.json();
  } catch {
    // fallback: malformed legacy JSON object is skipped during manifest cutover
    return null;
  }
}

async function rebuildVersionStatements(
  ctx: IRebuildEntityContext,
  options: { readonly resourceId: string; readonly collection: 'pages' | 'prefabs'; readonly name: string; readonly versionsMap: Record<string, unknown>; readonly initialMaxRev: number },
): Promise<{ readonly statements: ISqlStatement[]; readonly maxRev: number }> {
  const statements: ISqlStatement[] = [];
  let maxRev = options.initialMaxRev;
  for (const [revStr, rawStatus] of Object.entries(options.versionsMap)) {
    const rev = Number(revStr);
    const status = rawStatus === 'published' || rawStatus === 'archived' ? rawStatus : null;
    if (!Number.isSafeInteger(rev) || rev < 1 || !status) continue;
    const doc = await readJsonFromStore(ctx.store, `${options.collection}/${options.name}/versions/${rev}.json`);
    if (!doc || typeof doc !== 'object') continue;
    const uploaded = await putImmutableBlob(ctx.store, doc);
    const pattern = options.collection === 'pages' && typeof (doc as { pattern?: unknown }).pattern === 'string'
      ? (doc as { pattern: string }).pattern
      : null;
    if (rev > maxRev) maxRev = rev;
    statements.push(ctx.database.prepare(
      'INSERT INTO project_content_versions (project_id, resource_id, rev, status, blob_key, blob_sha256, pattern, roots_entry_json, created_at_ms) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(ctx.projectId, options.resourceId, rev, status, uploaded.key, uploaded.sha256, pattern, JSON.stringify(rootsEntryOf(options.collection, doc)), ctx.nowMs));
  }
  return { statements, maxRev };
}

async function rebuildDraftStatements(
  ctx: IRebuildEntityContext,
  options: { readonly resourceId: string; readonly collection: 'pages' | 'prefabs'; readonly name: string },
): Promise<ISqlStatement[]> {
  const draftPrefix = `${options.collection}/${options.name}/drafts/`;
  const draftKeys = ctx.keys.filter((k) => k.startsWith(draftPrefix) && parseContentPath(k)?.kind === 'draft');
  const statements: ISqlStatement[] = [];
  for (const draftKey of draftKeys) {
    const dt = parseContentPath(draftKey);
    if (dt?.kind !== 'draft') continue;
    const doc = await readJsonFromStore(ctx.store, draftKey);
    if (!doc || typeof doc !== 'object') continue;
    const uploaded = await putImmutableBlob(ctx.store, doc);
    const d = doc as { seq?: unknown; baseRev?: unknown; title?: unknown; pattern?: unknown; createdAt?: unknown };
    const seq = typeof d.seq === 'number' && Number.isSafeInteger(d.seq) && d.seq >= 1 ? d.seq : 1;
    const baseRev = typeof d.baseRev === 'number' && Number.isSafeInteger(d.baseRev) && d.baseRev >= 1 ? d.baseRev : null;
    statements.push(ctx.database.prepare(
      'INSERT INTO project_content_drafts (project_id, resource_id, draft_id, seq, base_rev, blob_key, blob_sha256, created_at, title, pattern, updated_at_ms) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(
      ctx.projectId, options.resourceId, dt.draftId, seq, baseRev, uploaded.key, uploaded.sha256,
      typeof d.createdAt === 'string' ? d.createdAt : null,
      typeof d.title === 'string' ? d.title : null,
      typeof d.pattern === 'string' ? d.pattern : null,
      ctx.nowMs,
    ));
  }
  return statements;
}

interface IParsedMetaFields {
  readonly scopeId: string;
  readonly accessVersion: number;
  readonly liveRev: number | null;
  readonly versionsMap: Record<string, unknown>;
  readonly locked: number;
  readonly entityType: 'page' | 'unit' | null;
  readonly entityEndpoint: 'handler' | 'action' | null;
  readonly namesJson: string | null;
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));

const positiveIntOrNull = (value: unknown): number | null => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null);

function parseMetaFields(ctx: IRebuildEntityContext, rawMeta: Record<string, unknown>): IParsedMetaFields {
  const scopeId = typeof rawMeta.scopeId === 'string' && ctx.validScopes.has(rawMeta.scopeId) ? rawMeta.scopeId : ctx.fallbackScope;
  return {
    scopeId,
    accessVersion: positiveIntOrNull(rawMeta.accessVersion) ?? 1,
    liveRev: positiveIntOrNull(rawMeta.live),
    versionsMap: isPlainRecord(rawMeta.versions) ? rawMeta.versions : {},
    locked: rawMeta.locked === true ? 1 : 0,
    entityType: rawMeta.type === 'page' || rawMeta.type === 'unit' ? rawMeta.type : null,
    entityEndpoint: rawMeta.endpoint === 'handler' || rawMeta.endpoint === 'action' ? rawMeta.endpoint : null,
    namesJson: isPlainRecord(rawMeta.names) ? JSON.stringify(rawMeta.names) : null,
  };
}

async function rebuildMetaEntity(ctx: IRebuildEntityContext, metaKey: string): Promise<IRebuildEntityResult | null> {
  const target = parseContentPath(metaKey);
  if (target?.kind !== 'meta') return null;
  const rawMeta = await readJsonFromStore(ctx.store, metaKey);
  if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) return null;
  const fields = parseMetaFields(ctx, rawMeta as Record<string, unknown>);
  const lookupKey = `${target.collection}/${target.name}`;
  const existing = await ctx.database.prepare(
    'SELECT resource_id, incarnation, scope_id, access_version FROM resource_ownership WHERE project_id = ? AND kind = ? AND lookup_key = ? AND state = \'live\'',
  ).bind(ctx.projectId, target.collection, lookupKey).first<{ resource_id: string; incarnation: string; scope_id: string | null; access_version: number }>();

  const resourceId = existing?.resource_id ?? crypto.randomUUID();
  const statements: ISqlStatement[] = [];
  if (!existing) {
    statements.push(ctx.database.prepare(
      'INSERT INTO resource_ownership (project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state) VALUES (?, ?, ?, ?, ?, ?, ?, \'live\')',
    ).bind(ctx.projectId, resourceId, target.collection, lookupKey, crypto.randomUUID(), fields.scopeId, fields.accessVersion));
  }

  const versions = await rebuildVersionStatements(ctx, { resourceId, collection: target.collection, name: target.name, versionsMap: fields.versionsMap, initialMaxRev: fields.liveRev ?? 0 });
  const drafts = await rebuildDraftStatements(ctx, { resourceId, collection: target.collection, name: target.name });
  statements.push(ctx.database.prepare(
    'INSERT INTO project_content_entities (project_id, resource_id, kind, name, live_rev, next_rev, locked, type, endpoint, names_json, deleted) '
    + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)',
  ).bind(ctx.projectId, resourceId, target.collection, target.name, fields.liveRev, versions.maxRev + 1, fields.locked, fields.entityType, fields.entityEndpoint, fields.namesJson));
  statements.push(...versions.statements, ...drafts);
  return { statements, kind: target.collection, draftCount: drafts.length };
}

function projectRecordFromRow(row: IProjectRow): IProjectRecord {
  return {
    id: row.id,
    subdomain: row.subdomain,
    status: 'active',
    mode: row.mode as IProjectRecord['mode'],
    storage: { bucket: row.storage_bucket, prefix: row.storage_prefix },
    createdAt: row.created_at,
    publicOrigin: row.public_origin,
    namespace: row.namespace,
    disabledDistributions: JSON.parse(row.disabled_distributions || '[]') as string[],
    ready: row.ready === 1,
  };
}

function projectConfigOf(rawConfig: unknown, namespace: string): Record<string, unknown> {
  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) return { namespace };
  const record = rawConfig as Record<string, unknown>;
  return { ...record, namespace: record.namespace ?? namespace };
}

async function rebuildSingleProject(
  database: ISqlDatabase,
  manifests: SqlContentManifest,
  options: { readonly project: IProjectRecord; readonly store: IStoreCapability },
): Promise<IRebuiltProjectSummary> {
  const { project, store } = options;
  const keys = (await store.list('')).map((one) => one.key);
  const configObj = projectConfigOf(await readJsonFromStore(store, CONFIG_PATH), project.namespace);
  const icon = siteIconPointerOf(await readJsonFromStore(store, ICON_PATH));
  const gone = keys.filter((k) => k.startsWith(GONE_PREFIX)).map((k) => parseGoneKey(k.slice(GONE_PREFIX.length))).filter((p): p is string => p !== null);

  const scopesResult = await database.prepare('SELECT id FROM project_scopes WHERE project_id = ?').bind(project.id).all<{ id: string }>();
  const validScopes = new Set(scopesResult.results.map((s) => s.id));
  const fallbackScope = validScopes.has('common') ? 'common' : (scopesResult.results[0]?.id ?? 'common');
  const nowMs = Date.now();
  const statements: ISqlStatement[] = [
    database.prepare(
      'INSERT INTO project_content_heads (project_id, revision, generation, config_json, icon_tag, icon_type, synced_revision, manifest_etag, updated_at_ms) '
      + 'VALUES (?, 1, ?, ?, ?, ?, 0, NULL, ?)',
    ).bind(project.id, `1-${crypto.randomUUID()}`, JSON.stringify(configObj), icon?.tag ?? null, icon?.type ?? null, nowMs),
    ...[...new Set(gone)].map((pattern) => database.prepare('INSERT OR IGNORE INTO project_content_gone (project_id, pattern) VALUES (?, ?)').bind(project.id, pattern)),
  ];

  const ctx: IRebuildEntityContext = { database, store, projectId: project.id, keys, validScopes, fallbackScope, nowMs };
  let pageCount = 0;
  let prefabCount = 0;
  let draftCount = 0;
  for (const metaKey of keys.filter((k) => parseContentPath(k)?.kind === 'meta')) {
    const entity = await rebuildMetaEntity(ctx, metaKey);
    if (!entity) continue;
    statements.push(...entity.statements);
    draftCount += entity.draftCount;
    if (entity.kind === 'pages') pageCount++;
    else prefabCount++;
  }

  await database.batch(statements);
  const synced = await syncSiteManifest(store, manifests, project.id, 1);
  return { id: project.id, subdomain: project.subdomain, pages: pageCount, prefabs: prefabCount, drafts: draftCount, revision: synced.revision };
}

/**
 * Operator-only cutover helper: builds `project_content_*` rows, immutable `blobs/<sha256>.json`,
 * and `manifest.json` from existing legacy R2 objects for active projects lacking a manifest head.
 */
export async function rebuildProjectManifests(input: {
  readonly database: ISqlDatabase;
  readonly openStore: (project: IProjectRecord) => IStoreCapability | null;
  readonly projectId?: string;
}): Promise<IRebuildManifestsResult> {
  const query = input.projectId
    ? input.database.prepare('SELECT id, subdomain, status, mode, storage_bucket, storage_prefix, created_at, public_origin, namespace, disabled_distributions, ready FROM projects WHERE id = ? AND status = \'active\' AND ready = 1').bind(input.projectId)
    : input.database.prepare('SELECT id, subdomain, status, mode, storage_bucket, storage_prefix, created_at, public_origin, namespace, disabled_distributions, ready FROM projects WHERE status = \'active\' AND ready = 1 ORDER BY subdomain');
  const rows = await query.all<IProjectRow>();
  const manifests = new SqlContentManifest(input.database);
  const rebuilt: IRebuiltProjectSummary[] = [];
  const skipped: string[] = [];

  for (const row of rows.results) {
    if (await manifests.readHead(row.id)) {
      skipped.push(row.subdomain);
      continue;
    }
    const project = projectRecordFromRow(row);
    const store = input.openStore(project);
    if (!store) {
      skipped.push(row.subdomain);
      continue;
    }
    rebuilt.push(await rebuildSingleProject(input.database, manifests, { project, store }));
  }
  return { rebuilt, skipped };
}
