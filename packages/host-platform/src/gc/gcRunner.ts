import { putAll } from '@mosetta/build/release-artifacts';
import { collectRetirements } from './projectPurge';
import type { IProjectPurgeConfig } from './projectPurge';
import { readGcCatalog } from './gcCatalog';
import { rememberPrunedBindings } from './gcBindings';
import { STORE_INDEX_KEY } from '@mosetta/core/catalog';
import type { IStoreConnector } from '@mosetta/stores';
import { GcMetadataReader, GcMetadataSweeper } from '@mosetta/tenancy';
import type { IProjectRecord, ISqlDatabase } from '@mosetta/tenancy';
import {
  collectPaletteVersionsFromDoc,
  isSystemSubdomain,
  planProjectGc,
  summarizeGcPlans,
} from './gcPlanner';
import type { GcStoreClient } from './gcStoreClient';
import { HostPlatformUnavailableError } from '../errors';
import { listGcProjects } from './gcListings';
import type { IGcListing, IGcStores } from './gcListings';
import { collectContent, combineGcPlans } from './gcDelegation';
import type { TLoadContent } from './gcDelegation';
import {
  clampOptionalInt,
  DEFAULT_GC_DRAFT_TTL_MS,
  DEFAULT_GC_GRACE_WINDOW_MS,
  DEFAULT_GC_KEEP_REVISIONS,
} from './gcTypes';
import type {
  IGcBindingInventory,
  IGcDraftPoolLike,
  IGcObjectInfo,
  IGcProjectPlan,
  IGcProjectSnapshot,
  IGcRunResult,
  TGcStorePlane,
} from './gcTypes';

const SOURCE_SNAPSHOT_RE = /^sources\/((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)\/(?:head|snapshots\/(\d+))\.json$/;

export interface IRunOperatorGcOptions extends IProjectPurgeConfig {
  readonly database: ISqlDatabase;
  readonly providers: (project: IProjectRecord) => readonly IStoreConnector[];
  readonly contentFetch: typeof fetch;
  readonly apply?: boolean;
  readonly projectSubdomain?: string;
  readonly keepRevisions?: number;
  readonly graceWindowMs?: number;
  readonly draftTtlMs?: number;
  readonly nowMs?: number;
  readonly bindingInventory?: () => Promise<IGcBindingInventory>;
  readonly loadContent?: TLoadContent;
  readonly referenceProjects?: ReadonlySet<string>;
}

async function readSourceBlobShas(
  privateCode: GcStoreClient | null,
  privateObjects: readonly IGcObjectInfo[],
  keepSnapshots: number,
): Promise<Set<string>> {
  const shas = new Set<string>();
  if (!privateCode || !privateObjects.some((obj) => obj.key.startsWith('sources/blobs/'))) return shas;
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
  await putAll(keysToRead, async (key) => {
    const snap = await privateCode.readJson<{ files?: Record<string, string> }>(key);
    for (const sha of Object.values(snap?.value?.files ?? {})) {
      if (typeof sha === 'string') shas.add(sha.toLowerCase());
    }
  }, 2);
  return shas;
}

async function readReferencedPaletteVersions(
  content: GcStoreClient | null,
  blobKeys: readonly string[],
): Promise<Set<string>> {
  const referenced = new Set<string>();
  if (!content) return referenced;
  await putAll([...blobKeys], async (blobKey) => {
    const doc = await content.readJson<unknown>(blobKey);
    if (!doc) throw new HostPlatformUnavailableError('Missing a reachable content blob during GC');
    collectPaletteVersionsFromDoc(doc.value, referenced);
  }, 3);
  return referenced;
}

function referencesOf(listing: IGcListing, content?: IGcProjectPlan, requested?: ReadonlySet<string>): Promise<Set<string>> {
  if (content) return Promise.resolve(new Set(content.keptPaletteReleases));
  const { state, stores } = listing;
  if (state.hasActiveIoOperation || (requested && !requested.has(state.project.id))) return Promise.resolve(new Set());
  if (requested && !stores.content && state.reachableContentBlobKeys.length) throw new HostPlatformUnavailableError('Missing GC content provider');
  return readReferencedPaletteVersions(stores.content, state.reachableContentBlobKeys);
}

async function buildProjectSnapshot(
  listing: IGcListing,
  policy: { readonly nowMs: number; readonly keepRevisions: number; readonly graceWindowMs: number; readonly draftTtlMs: number },
  split: { content?: IGcProjectPlan; requested?: ReadonlySet<string> },
): Promise<IGcProjectSnapshot> {
  const { state: sqlState, stores, publicCodeObjects, privateCodeObjects, contentObjects, mediaPrivateObjects } = listing;
  const hasActiveIoOperation = sqlState.hasActiveIoOperation || split.content?.protectedByActiveIo === true;
  const code = hasActiveIoOperation || (!publicCodeObjects.length && !privateCodeObjects.length)
    ? { publicCode: null, privateCode: null } : stores;
  const drafts = publicCodeObjects.some((obj) => obj.key.startsWith('drafts/'));
  const [catalog, draftPoolRes, reachableSourceBlobShas, referencedPaletteVersions] = await Promise.all([
    readGcCatalog(code, publicCodeObjects, privateCodeObjects),
    drafts ? code.publicCode?.readJson<IGcDraftPoolLike>('drafts/pool.json') : null,
    readSourceBlobShas(code.privateCode, privateCodeObjects, policy.keepRevisions),
    referencesOf(listing, split.content, split.requested),
  ]);
  return {
    projectId: sqlState.project.id,
    subdomain: sqlState.project.subdomain,
    isSystemProject: isSystemSubdomain(sqlState.project.subdomain),
    hasActiveIoOperation,
    ...policy,
    publicCodeObjects,
    privateCodeObjects,
    contentObjects,
    mediaPrivateObjects,
    ...catalog,
    referencedPaletteVersions,
    referencedContentBlobKeys: new Set(sqlState.reachableContentBlobKeys),
    reachableSourceBlobShas,
    draftPool: draftPoolRes?.value ?? null,
    activeMediaStagingKeys: new Set(sqlState.activeMediaStagingKeys),
    savedMediaKeys: new Set(sqlState.savedMediaKeys),
    deletedMedia: split.content ? [] : sqlState.deletedMedia,
    expiredContentDrafts: split.content ? [] : sqlState.expiredContentDrafts,
    expiredMediaTickets: split.content ? [] : sqlState.expiredMediaTickets,
    expiredMediaLeases: split.content ? [] : sqlState.expiredMediaLeases,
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

async function applyProjectSweeps(plan: IGcProjectPlan, stores: IGcStores, db: ISqlDatabase): Promise<{ readonly deletedObjects: number; readonly deletedBytes: number; readonly deletedSqlRows: number }> {
  let deletedObjects = 0;
  let deletedBytes = 0;
  const storeMap: Record<TGcStorePlane, GcStoreClient | null> = { 'public-code': stores.publicCode, 'private-code': stores.privateCode, content: stores.content, media: stores.media };
  for (const item of plan.objectDeletes) {
    const client = storeMap[item.store];
    if (!client && item.category === 'orphanMedia') throw new HostPlatformUnavailableError('Missing media GC store');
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
    deletedMedia: plan.deletedMedia,
    expiredContentDrafts: plan.expiredContentDrafts,
    expiredMediaTickets: plan.expiredMediaTickets,
    expiredMediaLeases: plan.expiredMediaLeases,
  });
  return { deletedObjects, deletedBytes, deletedSqlRows };
}

function policyOf(options: IRunOperatorGcOptions) {
  const apply = options.apply === true;
  const nowMs = options.nowMs ?? Date.now();
  const keepRevisions = Math.max(1, Math.min(100, options.keepRevisions ?? DEFAULT_GC_KEEP_REVISIONS));
  const graceWindowMs = Math.max(0, options.graceWindowMs ?? DEFAULT_GC_GRACE_WINDOW_MS);
  const draftTtlMs = Math.max(graceWindowMs, options.draftTtlMs ?? DEFAULT_GC_DRAFT_TTL_MS);

  return { apply, nowMs, keepRevisions, graceWindowMs, draftTtlMs };
}

async function prepareGc(options: IRunOperatorGcOptions, policy: ReturnType<typeof policyOf>) {
  const { nowMs, keepRevisions, graceWindowMs, draftTtlMs } = policy;
  const sqlSnapshot = await GcMetadataReader.readSnapshot(options.database, {
    nowMs,
    keepRevisions,
    graceWindowMs,
    draftTtlMs,
    projectSubdomain: options.projectSubdomain,
  });

  const inventory = sqlSnapshot.projects.length ? await options.bindingInventory?.() : undefined;
  const grouped = !inventory && !options.projectSubdomain && Boolean(options.loadContent || options.referenceProjects);
  const listings = await listGcProjects(sqlSnapshot.projects, { ...options, inventory, grouped });
  const content = options.loadContent ? await collectContent(listings, options.loadContent, nowMs) : undefined;
  return { content, listings, inventory, pending: sqlSnapshot.retirements };
}

/** Runs portable mark-and-sweep GC across all (or one) projects. Dry-run by default (`apply !== true`). */
export async function runOperatorGc(options: IRunOperatorGcOptions): Promise<IGcRunResult> {
  const policy = policyOf(options);
  const { apply, nowMs, keepRevisions, graceWindowMs, draftTtlMs } = policy;
  const { listings, content, inventory, pending } = await prepareGc(options, policy);
  const plans: IGcProjectPlan[] = [];
  let { deletedObjects, deletedBytes, deletedSqlRows } = content?.summary ?? { deletedObjects: 0, deletedBytes: 0, deletedSqlRows: 0 };

  for (const listing of listings) {
    const { stores } = listing;
    const remote = content?.plans.get(listing.state.project.id);
    const snapshot = await buildProjectSnapshot(listing, { nowMs, keepRevisions, graceWindowMs, draftTtlMs },
      { content: remote, requested: options.referenceProjects });
    const plan = planProjectGc(snapshot);
    plans.push(remote ? combineGcPlans(plan, remote) : plan);
    if (apply) {
      await rememberPrunedBindings(snapshot, plan.prunedPaletteReleases, stores.privateCode);
      const applied = await applyProjectSweeps(plan, stores, options.database);
      deletedObjects += applied.deletedObjects;
      deletedBytes += applied.deletedBytes;
      deletedSqlRows += applied.deletedSqlRows;
    }
  }

  if (apply) await inventory?.flush();
  const retirements = content ? content.summary.retirements : await collectRetirements(options, apply, pending);
  return {
    ok: true,
    dryRun: !apply,
    applied: apply,
    generatedAt: new Date(nowMs).toISOString(),
    policy: { keepRevisions, graceWindowMs, draftTtlMs },
    summary: { ...summarizeGcPlans(plans, { deletedObjects, deletedBytes, deletedSqlRows }), retirements },
    projects: plans,
  };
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
  readonly purge?: IProjectPurgeConfig;
  readonly contentOnly?: boolean;
  readonly database: ISqlDatabase;
  readonly providers: (project: IProjectRecord) => readonly IStoreConnector[];
  readonly contentFetch: typeof fetch;
}): Promise<Response> {
  const raw = await input.request.json().catch(() => null) as Record<string, unknown> | null;
  const payload = parseOperatorGcPayload(raw);
  const apply = payload.apply === true;
  const projectSubdomain = typeof payload.project === 'string' ? payload.project : undefined;
  const keepRevisions = clampOptionalInt(raw?.keepRevisions, 1, 100);
  const graceHours = clampOptionalInt(raw?.graceWindowHours, 0, 24 * 90);
  if (input.contentOnly && (!Array.isArray(raw?.referenceProjects) || typeof raw.nowMs !== 'number')) {
    return new Response(null, { status: 400 });
  }
  const result = await runOperatorGc({
    ...input.purge,
    database: input.database,
    providers: input.contentOnly
      ? (project) => input.providers(project).filter((provider) => provider.store === 'content' || provider.store === 'media')
      : input.providers,
    ...(input.contentOnly ? { referenceProjects: new Set(raw!.referenceProjects as string[]), nowMs: raw!.nowMs as number } : {}),
    contentFetch: input.contentFetch,
    apply,
    projectSubdomain,
    keepRevisions,
    ...(graceHours !== undefined ? { graceWindowMs: graceHours * 60 * 60 * 1000 } : {}),
  });
  if (input.contentOnly) {
    // The API recomputes category totals. Avoid sending the same empty tables for every project.
    const projects = result.projects.map((plan) => ({ ...plan, byCategory: undefined }));
    return Response.json({ ...result, projects, contentOnly: true }, { headers: { 'cache-control': 'private, no-store' } });
  }
  return Response.json(result, { headers: { 'cache-control': 'private, no-store' } });
}
