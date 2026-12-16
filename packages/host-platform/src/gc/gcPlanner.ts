import { releaseArtifactBindingKey } from '@mosetta/build/release-artifacts';
import { planIncompleteBindings } from './gcBindings';
import { isDepId, parseBlueprintRef } from '@mosetta/core/internal';
import { planDeletedMedia } from './gcMedia';
import type {
  IGcCategoryCounts,
  IGcObjectInfo,
  IGcPlannedObjectDelete,
  IGcProjectPlan,
  IGcProjectSnapshot,
  IGcRunSummary,
  TGcStorePlane,
  TGcSweepCategory,
} from './gcTypes';

const SYSTEM_SUBDOMAINS = new Set(['platform', 'api', 'cabinet', 'assistant', 'landing', 'docs', 'template']);
const RELEASE_KEY_RE = /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\//;
const DEP_KEY_RE = /^deps\/((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@[^/]+)\//;
const SOURCE_BLOB_RE = /^sources\/blobs\/([a-f0-9]{64})$/i;
const CONTENT_BLOB_RE = /^blobs\/[a-f0-9]{64}\.json$/i;
const DRAFT_POOL_GEN_RE = /^drafts\/((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)\/pool-([^/]+)\.json$/;
const DRAFT_BUILD_RE = /^drafts\/((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)\/([^/]+)\//;

export function isSystemSubdomain(subdomain: string): boolean {
  return SYSTEM_SUBDOMAINS.has(subdomain);
}

export function isSystemPaletteName(pkg: string): boolean {
  return pkg.startsWith('@mosetta/');
}

/** Recursively extracts `<pkg>@<ver>` palette release keys referenced anywhere inside a page/prefab doc. */
export function collectPaletteVersionsFromDoc(doc: unknown, out: Set<string>): void {
  if (!doc || typeof doc !== 'object') return;
  if (Array.isArray(doc)) {
    for (const item of doc) collectPaletteVersionsFromDoc(item, out);
    return;
  }
  const obj = doc as Record<string, unknown>;
  if (typeof obj.reference === 'string') {
    const parsed = parseBlueprintRef(obj.reference);
    if (parsed) out.add(`${parsed.pkg}@${parsed.version}`);
  }
  if (Array.isArray(obj.children)) collectPaletteVersionsFromDoc(obj.children, out);
  if (obj.tree && typeof obj.tree === 'object') collectPaletteVersionsFromDoc(obj.tree, out);
}

function isWithinGraceWindow(obj: IGcObjectInfo, nowMs: number, graceWindowMs: number): boolean {
  if (typeof obj.lastModifiedMs !== 'number' || !Number.isFinite(obj.lastModifiedMs)) return false;
  return (nowMs - obj.lastModifiedMs) < graceWindowMs;
}

function extractDepPrefixFromId(id: string): string | null {
  if (!isDepId(id)) return null;
  const body = id.slice('deps/'.length);
  const atIdx = body.startsWith('@') ? body.indexOf('@', body.indexOf('/') + 1) : body.indexOf('@');
  if (atIdx < 0) return null;
  const slashAfterVer = body.indexOf('/', atIdx + 1);
  return slashAfterVer < 0 ? body : body.slice(0, slashAfterVer);
}

function privateRoots(snapshot: IGcProjectSnapshot): Set<string> {
  const kept = new Set(snapshot.referencedPaletteVersions);
  for (const [pkg, meta] of Object.entries(snapshot.privateIndexPalettes ?? {})) {
    if (meta.latest) kept.add(`${pkg}@${meta.latest}`);
    for (const ver of meta.versions ?? []) {
      if (!snapshot.publicIndexPalettes[pkg]?.versions?.includes(ver)) kept.add(`${pkg}@${ver}`);
    }
  }
  return kept;
}

function collectReachableReleases(snapshot: IGcProjectSnapshot): Set<string> {
  const kept = privateRoots(snapshot);
  for (const [pkg, meta] of Object.entries(snapshot.publicIndexPalettes)) {
    if (meta.latest) kept.add(`${pkg}@${meta.latest}`);
    if (snapshot.isSystemProject || isSystemPaletteName(pkg)) {
      for (const ver of meta.versions ?? []) kept.add(`${pkg}@${ver}`);
    }
  }
  for (const obj of [...snapshot.publicCodeObjects, ...snapshot.privateCodeObjects]) {
    const m = RELEASE_KEY_RE.exec(obj.key);
    if (m && (snapshot.isSystemProject || isSystemPaletteName(m[1]))) kept.add(`${m[1]}@${m[2]}`);
  }
  return kept;
}

function collectReachableDeps(snapshot: IGcProjectSnapshot, keptReleases: ReadonlySet<string>): Set<string> {
  const deps = new Set<string>();
  for (const id of snapshot.indexedDependencies ?? []) {
    const dep = extractDepPrefixFromId(id);
    if (dep) deps.add(dep);
  }
  for (const relKey of keptReleases) {
    const manifest = snapshot.releaseManifests.get(relKey);
    for (const entity of manifest?.entities ?? []) {
      const idDep = typeof entity.id === 'string' ? extractDepPrefixFromId(entity.id) : null;
      if (idDep) deps.add(idDep);
      for (const dep of [...(entity.dependencies ?? []), ...(entity.lazyDependencies ?? [])]) {
        const d = extractDepPrefixFromId(dep);
        if (d) deps.add(d);
      }
    }
  }
  return deps;
}

function classifyActiveDraftIds(snapshot: IGcProjectSnapshot): {
  readonly activeIds: Set<string>;
  readonly activePoolGens: Readonly<Record<string, string>>;
} {
  const activeIds = new Set<string>();
  const cutoff = Math.min(snapshot.nowMs - snapshot.draftTtlMs, snapshot.nowMs - snapshot.graceWindowMs);
  for (const d of snapshot.draftPool?.drafts ?? []) {
    const atMs = d.at ? Date.parse(d.at) : NaN;
    if (!Number.isFinite(atMs) || atMs >= cutoff) {
      activeIds.add(`${d.pkg}/${d.id}`);
    }
  }
  return { activeIds, activePoolGens: snapshot.draftPool?.generations ?? {} };
}

interface ISweepCtx {
  readonly snapshot: IGcProjectSnapshot;
  readonly keptReleases: ReadonlySet<string>;
  readonly reserved: ReadonlySet<string | null>;
  readonly reachableDeps: ReadonlySet<string>;
  readonly activeDraftIds: ReadonlySet<string>;
  readonly activePoolGens: Readonly<Record<string, string>>;
  readonly deletes: IGcPlannedObjectDelete[];
  readonly prunedReleases: Set<string>;
  protectedByGraceWindow: number;
}

function considerObject(
  ctx: ISweepCtx,
  candidate: { readonly store: TGcStorePlane; readonly obj: IGcObjectInfo; readonly category: TGcSweepCategory },
): void {
  if (isWithinGraceWindow(candidate.obj, ctx.snapshot.nowMs, ctx.snapshot.graceWindowMs)) {
    ctx.protectedByGraceWindow++;
    return;
  }
  ctx.deletes.push({ store: candidate.store, key: candidate.obj.key, size: candidate.obj.size, category: candidate.category });
}

function sweepCodeObjects(ctx: ISweepCtx, store: 'public-code' | 'private-code', objects: readonly IGcObjectInfo[]): void {
  for (const obj of objects) {
    const claim = releaseArtifactBindingKey(store === 'public-code' ? 'public' : 'private', obj.key);
    if (ctx.reserved.has(claim)) continue;
    const relMatch = RELEASE_KEY_RE.exec(obj.key);
    if (relMatch) {
      const relKey = `${relMatch[1]}@${relMatch[2]}`;
      if (!ctx.keptReleases.has(relKey)) {
        considerObject(ctx, { store, obj, category: 'paletteRelease' });
        if (!isWithinGraceWindow(obj, ctx.snapshot.nowMs, ctx.snapshot.graceWindowMs)) ctx.prunedReleases.add(relKey);
      }
      continue;
    }
    const depMatch = DEP_KEY_RE.exec(obj.key);
    if (depMatch) {
      if (!ctx.reachableDeps.has(depMatch[1])) considerObject(ctx, { store, obj, category: 'orphanDep' });
      continue;
    }
    const blobMatch = SOURCE_BLOB_RE.exec(obj.key);
    if (blobMatch) {
      if (!ctx.snapshot.reachableSourceBlobShas.has(blobMatch[1].toLowerCase())) {
        considerObject(ctx, { store, obj, category: 'orphanSourceBlob' });
      }
      continue;
    }
    const poolGenMatch = DRAFT_POOL_GEN_RE.exec(obj.key);
    if (poolGenMatch) {
      if (ctx.activePoolGens[poolGenMatch[1]] !== poolGenMatch[2]) considerObject(ctx, { store, obj, category: 'expiredCodeDraft' });
      continue;
    }
    const draftMatch = DRAFT_BUILD_RE.exec(obj.key);
    if (draftMatch && !ctx.activeDraftIds.has(`${draftMatch[1]}/${draftMatch[2]}`)) {
      considerObject(ctx, { store, obj, category: 'expiredCodeDraft' });
    }
  }
}

function sweepContentAndMedia(ctx: ISweepCtx): void {
  for (const obj of ctx.snapshot.contentObjects) {
    if (CONTENT_BLOB_RE.test(obj.key) && !ctx.snapshot.referencedContentBlobKeys.has(obj.key)) {
      considerObject(ctx, { store: 'content', obj, category: 'orphanContentBlob' });
    }
  }
  for (const obj of ctx.snapshot.mediaPrivateObjects) {
    if (obj.key.includes('__mosetta_media__/staging/') || obj.key.startsWith('staging/')) {
      if (!ctx.snapshot.activeMediaStagingKeys.has(obj.key)) considerObject(ctx, { store: 'media', obj, category: 'tempMedia' });
      continue;
    }
    if (obj.key.includes('__mosetta_media__/saved/') || obj.key.startsWith('saved/')) {
      if (!ctx.snapshot.savedMediaKeys.has(obj.key)) considerObject(ctx, { store: 'media', obj, category: 'orphanMedia' });
    }
  }
}

export function emptyCategoryCounts(): IGcCategoryCounts {
  return {
    incompleteBinding: { objects: 0, bytes: 0 },
    paletteRelease: { objects: 0, bytes: 0 },
    orphanDep: { objects: 0, bytes: 0 },
    orphanSourceBlob: { objects: 0, bytes: 0 },
    orphanContentBlob: { objects: 0, bytes: 0 },
    expiredCodeDraft: { objects: 0, bytes: 0 },
    tempMedia: { objects: 0, bytes: 0 },
    orphanMedia: { objects: 0, bytes: 0 },
  };
}

function accumulateCategories(deletes: readonly IGcPlannedObjectDelete[]): IGcCategoryCounts {
  const counts = emptyCategoryCounts() as Record<TGcSweepCategory, { objects: number; bytes: number }>;
  for (const item of deletes) {
    counts[item.category].objects++;
    counts[item.category].bytes += item.size;
  }
  return counts;
}

/** Pure, deterministic mark-and-sweep planner for a single project snapshot (zero I/O). */
export function planProjectGc(snapshot: IGcProjectSnapshot): IGcProjectPlan {
  const keptReleases = collectReachableReleases(snapshot);
  const reachableDeps = collectReachableDeps(snapshot, keptReleases);
  const { activeIds, activePoolGens } = classifyActiveDraftIds(snapshot);

  const bindings = snapshot.hasActiveIoOperation ? null : planIncompleteBindings(snapshot, reachableDeps);
  const ctx: ISweepCtx = {
    reserved: bindings?.reserved ?? new Set<string>(),
    snapshot,
    keptReleases,
    reachableDeps,
    activeDraftIds: activeIds,
    activePoolGens,
    deletes: bindings?.files ?? [],
    prunedReleases: new Set<string>(),
    protectedByGraceWindow: bindings?.protectedByGraceWindow ?? 0,
  };

  if (!snapshot.hasActiveIoOperation) {
    sweepCodeObjects(ctx, 'public-code', snapshot.publicCodeObjects);
    sweepCodeObjects(ctx, 'private-code', snapshot.privateCodeObjects);
  }
  if (bindings) ctx.deletes.push(...bindings.markers);
  sweepContentAndMedia(ctx);

  const deletedMedia = planDeletedMedia(snapshot, ctx.deletes);
  const expiredContentDrafts = snapshot.expiredContentDrafts.map(({ projectId, resourceId, draftId }) => ({ projectId, resourceId, draftId }));
  const expiredMediaTickets = snapshot.expiredMediaTickets.map((t) => ({
    projectId: t.projectId, ticketDigest: t.ticketDigest,
  }));
  const expiredMediaLeases = snapshot.expiredMediaLeases.map(({ projectId, id }) => ({ projectId, id }));

  const totalDeleteBytes = ctx.deletes.reduce((sum, d) => sum + d.size, 0);
  const totalDeleteSqlRows = expiredContentDrafts.length + expiredMediaTickets.length + expiredMediaLeases.length
    + deletedMedia.reduce((sum, item) => sum + (item.publicKey ? 2 : 1), 0);

  return {
    projectId: snapshot.projectId,
    subdomain: snapshot.subdomain,
    protectedByActiveIo: snapshot.hasActiveIoOperation,
    incompleteBindings: bindings?.incompleteBindings ?? 0,
    protectedByGraceWindow: ctx.protectedByGraceWindow,
    keptPaletteReleases: [...keptReleases].sort(),
    prunedPaletteReleases: [...ctx.prunedReleases].sort(),
    objectDeletes: ctx.deletes,
    deletedMedia,
    expiredContentDrafts,
    expiredMediaTickets,
    expiredMediaLeases,
    totalDeleteObjects: ctx.deletes.length,
    totalDeleteBytes,
    totalDeleteSqlRows,
    byCategory: accumulateCategories(ctx.deletes),
  };
}

/** Aggregates per-project GC plans into an installation-wide summary. */
export function summarizeGcPlans(
  plans: readonly IGcProjectPlan[],
  appliedStats: { readonly deletedObjects: number; readonly deletedBytes: number; readonly deletedSqlRows: number },
): IGcRunSummary {
  const allDeletes = plans.flatMap((p) => p.objectDeletes);
  return {
    projectsScanned: plans.length,
    protectedByActiveIo: plans.filter((p) => p.protectedByActiveIo).length,
    incompleteBindings: plans.reduce((sum, p) => sum + p.incompleteBindings, 0),
    protectedByGraceWindow: plans.reduce((sum, p) => sum + p.protectedByGraceWindow, 0),
    totalDeleteObjects: plans.reduce((sum, p) => sum + p.totalDeleteObjects, 0),
    totalDeleteBytes: plans.reduce((sum, p) => sum + p.totalDeleteBytes, 0),
    totalDeleteSqlRows: plans.reduce((sum, p) => sum + p.totalDeleteSqlRows, 0),
    deletedObjects: appliedStats.deletedObjects,
    deletedBytes: appliedStats.deletedBytes,
    deletedSqlRows: appliedStats.deletedSqlRows,
    byCategory: accumulateCategories(allDeletes),
  };
}
