import { STORE_INDEX_KEY } from '@mosetta/core/internal';
import type { IStoreConnector } from '@mosetta/stores';
import { GcMetadataReader, GcMetadataSweeper } from '@mosetta/tenancy';
import type { IGcProjectSqlState, IProjectRecord, ISqlDatabase } from '@mosetta/tenancy';
import {
  collectPaletteVersionsFromDoc,
  isSystemSubdomain,
  planProjectGc,
  summarizeGcPlans,
} from './gcPlanner';
import { GcStoreClient } from './gcStoreClient';
import {
  DEFAULT_GC_DRAFT_TTL_MS,
  DEFAULT_GC_GRACE_WINDOW_MS,
  DEFAULT_GC_KEEP_REVISIONS,
} from './gcTypes';
import type {
  IGcDraftPoolLike,
  IGcObjectInfo,
  IGcPaletteIndexEntry,
  IGcProjectPlan,
  IGcProjectSnapshot,
  IGcReleaseManifestLike,
  IGcRunResult,
  TGcStorePlane,
} from './gcTypes';

const SOURCE_SNAPSHOT_RE = /^sources\/((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)\/(?:head|snapshots\/(\d+))\.json$/;

export interface IRunOperatorGcOptions {
  readonly database: ISqlDatabase;
  readonly providers: (project: IProjectRecord) => readonly IStoreConnector[];
  readonly contentFetch: typeof fetch;
  readonly apply?: boolean;
  readonly projectSubdomain?: string;
  readonly keepRevisions?: number;
  readonly graceWindowMs?: number;
  readonly draftTtlMs?: number;
  readonly nowMs?: number;
}

interface IProjectStores {
  readonly publicCode: GcStoreClient | null;
  readonly privateCode: GcStoreClient | null;
  readonly content: GcStoreClient | null;
  readonly media: GcStoreClient | null;
}

function openProjectStores(
  connectors: readonly IStoreConnector[],
  fetchImpl: typeof fetch,
): IProjectStores {
  const find = (kind: TGcStorePlane): GcStoreClient | null => {
    const listable = (c: IStoreConnector): boolean => c.store === kind && c.connector.transport !== 'web';
    const conn = connectors.find((c) => listable(c) && c.intent === 'read-write')
      ?? connectors.find(listable);
    return conn ? new GcStoreClient(conn, fetchImpl) : null;
  };
  return {
    publicCode: find('public-code'),
    privateCode: find('private-code'),
    content: find('content'),
    media: find('media'),
  };
}

async function readSourceBlobShas(
  privateCode: GcStoreClient | null,
  privateObjects: readonly IGcObjectInfo[],
  keepSnapshots: number,
): Promise<Set<string>> {
  const shas = new Set<string>();
  if (!privateCode) return shas;
  const byPkg = new Map<string, { head?: string; snaps: { n: number; key: string }[] }>();
  for (const obj of privateObjects) {
    const m = SOURCE_SNAPSHOT_RE.exec(obj.key);
    if (!m) continue;
    const entry = byPkg.get(m[1]) ?? { snaps: [] };
    if (m[2] !== undefined) entry.snaps.push({ n: Number(m[2]), key: obj.key });
    else entry.head = obj.key;
    byPkg.set(m[1], entry);
  }
  const keysToRead: string[] = [];
  for (const entry of byPkg.values()) {
    if (entry.head) keysToRead.push(entry.head);
    entry.snaps.sort((a, b) => b.n - a.n);
    for (const s of entry.snaps.slice(0, keepSnapshots)) keysToRead.push(s.key);
  }
  for (const key of keysToRead) {
    const snap = await privateCode.readJson<{ files?: Record<string, string> }>(key);
    for (const sha of Object.values(snap?.value?.files ?? {})) {
      if (typeof sha === 'string') shas.add(sha.toLowerCase());
    }
  }
  return shas;
}

async function readReferencedPaletteVersions(
  content: GcStoreClient | null,
  blobKeys: readonly string[],
): Promise<Set<string>> {
  const referenced = new Set<string>();
  if (!content) return referenced;
  for (const blobKey of blobKeys) {
    const doc = await content.readJson<unknown>(blobKey);
    if (doc) collectPaletteVersionsFromDoc(doc.value, referenced);
  }
  return referenced;
}

async function readReleaseManifests(
  publicCode: GcStoreClient | null,
  publicCodeObjects: readonly IGcObjectInfo[],
): Promise<Map<string, IGcReleaseManifestLike>> {
  const manifests = new Map<string, IGcReleaseManifestLike>();
  if (!publicCode) return manifests;
  for (const obj of publicCodeObjects) {
    if (!obj.key.endsWith('/manifest.json') || obj.key.startsWith('drafts/')) continue;
    const relKey = obj.key.slice(0, -'/manifest.json'.length);
    const loaded = await publicCode.readJson<IGcReleaseManifestLike>(obj.key);
    if (loaded) manifests.set(relKey, loaded.value);
  }
  return manifests;
}

async function buildProjectSnapshot(
  sqlState: IGcProjectSqlState,
  stores: IProjectStores,
  policy: { readonly nowMs: number; readonly keepRevisions: number; readonly graceWindowMs: number; readonly draftTtlMs: number },
): Promise<IGcProjectSnapshot> {
  const [publicCodeObjects, privateCodeObjects, contentObjects, mediaPrivateObjects] = await Promise.all([
    stores.publicCode ? stores.publicCode.list('') : Promise.resolve<readonly IGcObjectInfo[]>([]),
    stores.privateCode ? stores.privateCode.list('') : Promise.resolve<readonly IGcObjectInfo[]>([]),
    stores.content ? stores.content.list('blobs/') : Promise.resolve<readonly IGcObjectInfo[]>([]),
    stores.media ? stores.media.list('__mosetta_media__/') : Promise.resolve<readonly IGcObjectInfo[]>([]),
  ]);

  const [indexRes, draftPoolRes, reachableSourceBlobShas, referencedPaletteVersions, releaseManifests] = await Promise.all([
    stores.publicCode?.readJson<{ palettes?: Record<string, IGcPaletteIndexEntry> }>(STORE_INDEX_KEY) ?? Promise.resolve(null),
    stores.publicCode?.readJson<IGcDraftPoolLike>('drafts/pool.json') ?? Promise.resolve(null),
    readSourceBlobShas(stores.privateCode, privateCodeObjects, policy.keepRevisions),
    readReferencedPaletteVersions(stores.content, sqlState.reachableContentBlobKeys),
    readReleaseManifests(stores.publicCode, publicCodeObjects),
  ]);

  return {
    projectId: sqlState.project.id,
    subdomain: sqlState.project.subdomain,
    isSystemProject: isSystemSubdomain(sqlState.project.subdomain),
    hasActiveIoOperation: sqlState.hasActiveIoOperation,
    ...policy,
    publicCodeObjects,
    privateCodeObjects,
    contentObjects,
    mediaPrivateObjects,
    publicIndexPalettes: indexRes?.value?.palettes ?? {},
    releaseManifests,
    referencedPaletteVersions,
    referencedContentBlobKeys: new Set(sqlState.reachableContentBlobKeys),
    reachableSourceBlobShas,
    draftPool: draftPoolRes?.value ?? null,
    activeMediaStagingKeys: new Set(sqlState.activeMediaStagingKeys),
    savedMediaKeys: new Set(sqlState.savedMediaKeys),
    expiredContentDrafts: sqlState.expiredContentDrafts,
    expiredMediaTickets: sqlState.expiredMediaTickets,
    expiredMediaLeases: sqlState.expiredMediaLeases,
  };
}

async function pruneIndexVersions(store: GcStoreClient | null, prunedReleases: ReadonlySet<string>): Promise<void> {
  if (!store || prunedReleases.size === 0) return;
  const loaded = await store.readJson<{ version: number; palettes?: Record<string, { latest?: string; versions?: string[] }> }>(STORE_INDEX_KEY);
  if (!loaded?.etag || !loaded.value.palettes) return;
  let changed = false;
  const nextPalettes: Record<string, { latest?: string; versions?: string[] }> = {};
  for (const [pkg, meta] of Object.entries(loaded.value.palettes)) {
    const filtered = (meta.versions ?? []).filter((v) => v === meta.latest || !prunedReleases.has(`${pkg}@${v}`));
    if (filtered.length !== (meta.versions ?? []).length) changed = true;
    nextPalettes[pkg] = { ...meta, versions: filtered };
  }
  if (changed) await store.putJsonIfMatch(STORE_INDEX_KEY, { ...loaded.value, palettes: nextPalettes }, loaded.etag);
}

async function applyProjectSweeps(plan: IGcProjectPlan, stores: IProjectStores, db: ISqlDatabase): Promise<{ readonly deletedObjects: number; readonly deletedBytes: number; readonly deletedSqlRows: number }> {
  let deletedObjects = 0;
  let deletedBytes = 0;
  const storeMap: Record<TGcStorePlane, GcStoreClient | null> = { 'public-code': stores.publicCode, 'private-code': stores.privateCode, content: stores.content, media: stores.media };
  for (const item of plan.objectDeletes) {
    const client = storeMap[item.store];
    if (client && await client.delete(item.key)) {
      deletedObjects++;
      deletedBytes += item.size;
    }
  }
  if (plan.prunedPaletteReleases.length > 0) {
    const prunedSet = new Set(plan.prunedPaletteReleases);
    await Promise.all([pruneIndexVersions(stores.publicCode, prunedSet), pruneIndexVersions(stores.privateCode, prunedSet)]);
  }
  const deletedSqlRows = await GcMetadataSweeper.applySqlDeletes(db, {
    expiredContentDrafts: plan.expiredContentDrafts,
    expiredMediaTickets: plan.expiredMediaTickets,
    expiredMediaLeases: plan.expiredMediaLeases,
  });
  return { deletedObjects, deletedBytes, deletedSqlRows };
}

/** Runs portable mark-and-sweep GC across all (or one) projects. Dry-run by default (`apply !== true`). */
export async function runOperatorGc(options: IRunOperatorGcOptions): Promise<IGcRunResult> {
  const apply = options.apply === true;
  const nowMs = options.nowMs ?? Date.now();
  const keepRevisions = Math.max(1, Math.min(100, options.keepRevisions ?? DEFAULT_GC_KEEP_REVISIONS));
  const graceWindowMs = Math.max(0, options.graceWindowMs ?? DEFAULT_GC_GRACE_WINDOW_MS);
  const draftTtlMs = Math.max(graceWindowMs, options.draftTtlMs ?? DEFAULT_GC_DRAFT_TTL_MS);

  const sqlSnapshot = await GcMetadataReader.readSnapshot(options.database, {
    nowMs,
    keepRevisions,
    graceWindowMs,
    draftTtlMs,
    projectSubdomain: options.projectSubdomain,
  });

  const plans: IGcProjectPlan[] = [];
  let deletedObjects = 0;
  let deletedBytes = 0;
  let deletedSqlRows = 0;

  for (const sqlState of sqlSnapshot.projects) {
    const stores = openProjectStores(options.providers(sqlState.project), options.contentFetch);
    const snapshot = await buildProjectSnapshot(sqlState, stores, { nowMs, keepRevisions, graceWindowMs, draftTtlMs });
    const plan = planProjectGc(snapshot);
    plans.push(plan);
    if (apply) {
      const applied = await applyProjectSweeps(plan, stores, options.database);
      deletedObjects += applied.deletedObjects;
      deletedBytes += applied.deletedBytes;
      deletedSqlRows += applied.deletedSqlRows;
    }
  }

  return {
    ok: true,
    dryRun: !apply,
    applied: apply,
    generatedAt: new Date(nowMs).toISOString(),
    policy: { keepRevisions, graceWindowMs, draftTtlMs },
    summary: summarizeGcPlans(plans, { deletedObjects, deletedBytes, deletedSqlRows }),
    projects: plans,
  };
}

function clampOptionalInt(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

/** Parses `/v1/operator/gc` JSON payload, keeping `dryRun: true` by default unless `apply: true` is explicit. */
export function parseOperatorGcPayload(raw: Record<string, unknown> | null): Record<string, unknown> {
  const apply = raw?.apply === true && raw?.dryRun !== true;
  return {
    dryRun: !apply,
    apply,
    ...(typeof raw?.project === 'string' && raw.project.trim() ? { project: raw.project.trim() } : {}),
    ...(typeof raw?.keepRevisions === 'number' ? { keepRevisions: raw.keepRevisions } : {}),
    ...(typeof raw?.graceWindowHours === 'number' ? { graceWindowHours: raw.graceWindowHours } : {}),
  };
}

/** HTTP handler for `/internal/platform/operator/gc`. Defaults strictly to `dryRun: true`. */
export async function runOperatorGcRequest(input: {
  readonly request: Request;
  readonly database: ISqlDatabase;
  readonly providers: (project: IProjectRecord) => readonly IStoreConnector[];
  readonly contentFetch: typeof fetch;
}): Promise<Response> {
  const raw = await input.request.json().catch(() => null) as Record<string, unknown> | null;
  const apply = raw?.apply === true && raw?.dryRun !== true;
  const projectSubdomain = typeof raw?.project === 'string' && raw.project.trim() ? raw.project.trim() : undefined;
  const keepRevisions = clampOptionalInt(raw?.keepRevisions, 1, 100);
  const graceHours = clampOptionalInt(raw?.graceWindowHours, 0, 24 * 90);
  const result = await runOperatorGc({
    database: input.database,
    providers: input.providers,
    contentFetch: input.contentFetch,
    apply,
    projectSubdomain,
    keepRevisions,
    ...(graceHours !== undefined ? { graceWindowMs: graceHours * 60 * 60 * 1000 } : {}),
  });
  return Response.json(result, { headers: { 'cache-control': 'private, no-store' } });
}
