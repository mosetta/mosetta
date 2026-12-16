import type { IProjectRecord } from '../model';
import type { ISqlDatabase, ISqlStatement } from '../sql';

export interface IGcReadMetadataOptions {
  readonly nowMs: number;
  readonly keepRevisions: number;
  readonly graceWindowMs: number;
  readonly draftTtlMs: number;
  readonly projectSubdomain?: string;
}

export interface IGcContentDraftRow {
  readonly projectId: string;
  readonly resourceId: string;
  readonly draftId: string;
  readonly blobKey: string;
  readonly updatedAtMs: number;
}

export interface IGcExpiredMediaTicketRow {
  readonly projectId: string;
  readonly ticketDigest: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly stagingKey: string;
  readonly expiresAtMs: number;
}

export interface IGcExpiredMediaLeaseRow {
  readonly projectId: string;
  readonly id: string;
  readonly expiresAtMs: number;
}

export interface IGcProjectSqlState {
  readonly project: IProjectRecord;
  readonly hasActiveIoOperation: boolean;
  readonly reachableContentBlobKeys: readonly string[];
  readonly activeContentDrafts: readonly IGcContentDraftRow[];
  readonly expiredContentDrafts: readonly IGcContentDraftRow[];
  readonly activeMediaStagingKeys: readonly string[];
  readonly savedMediaKeys: readonly string[];
  readonly publishedMediaKeys: readonly string[];
  readonly expiredMediaTickets: readonly IGcExpiredMediaTicketRow[];
  readonly expiredMediaLeases: readonly IGcExpiredMediaLeaseRow[];
}

export interface IGcSqlSnapshot {
  readonly projects: readonly IGcProjectSqlState[];
}

export interface IGcSqlDeletePlan {
  readonly expiredContentDrafts: readonly Pick<IGcContentDraftRow, 'projectId' | 'resourceId' | 'draftId'>[];
  readonly expiredMediaTickets: readonly Pick<IGcExpiredMediaTicketRow, 'projectId' | 'ticketDigest'>[];
  readonly expiredMediaLeases: readonly Pick<IGcExpiredMediaLeaseRow, 'projectId' | 'id'>[];
}

interface IProjectSqlRow {
  readonly id: string;
  readonly subdomain: string;
  readonly status: string;
  readonly mode: string;
  readonly storage_bucket: string | null;
  readonly storage_prefix: string;
  readonly created_at: string;
  readonly public_origin: string | null;
  readonly namespace: string | null;
  readonly disabled_distributions: string | null;
  readonly ready: number;
}

interface IVersionBlobRow { readonly project_id: string; readonly blob_key: string; }
interface IDraftSqlRow { readonly project_id: string; readonly resource_id: string; readonly draft_id: string; readonly blob_key: string; readonly updated_at_ms: number; }
interface IActiveIoRow { readonly project_id: string; }
interface IMediaTicketSqlRow { readonly project_id: string; readonly ticket_digest: string; readonly resource_id: string; readonly incarnation: string; readonly staging_key: string; readonly expires_at_ms: number; }
interface IMediaSavedSqlRow { readonly project_id: string; readonly saved_key: string; readonly final_key: string | null; }
interface IMediaLeaseSqlRow { readonly project_id: string; readonly id: string; readonly expires_at_ms: number; }

interface IMutableProjectAcc {
  readonly project: IProjectRecord;
  hasActiveIoOperation: boolean;
  readonly reachableContentBlobKeys: Set<string>;
  readonly activeContentDrafts: IGcContentDraftRow[];
  readonly expiredContentDrafts: IGcContentDraftRow[];
  readonly activeMediaStagingKeys: Set<string>;
  readonly savedMediaKeys: Set<string>;
  readonly publishedMediaKeys: Set<string>;
  readonly expiredMediaTickets: IGcExpiredMediaTicketRow[];
  readonly expiredMediaLeases: IGcExpiredMediaLeaseRow[];
}

function toProjectRecord(row: IProjectSqlRow): IProjectRecord {
  return {
    id: row.id,
    subdomain: row.subdomain,
    status: row.status as IProjectRecord['status'],
    mode: row.mode === 'dedicated' ? 'dedicated' : 'shared',
    storage: {
      bucket: row.storage_bucket,
      prefix: row.storage_prefix,
    },
    createdAt: row.created_at,
    publicOrigin: row.public_origin,
    namespace: row.namespace ?? row.subdomain,
    disabledDistributions: row.disabled_distributions ? (JSON.parse(row.disabled_distributions) as string[]) : [],
    ready: row.ready === 1,
  };
}

function createAcc(project: IProjectRecord): IMutableProjectAcc {
  return {
    project,
    hasActiveIoOperation: false,
    reachableContentBlobKeys: new Set<string>(),
    activeContentDrafts: [],
    expiredContentDrafts: [],
    activeMediaStagingKeys: new Set<string>(),
    savedMediaKeys: new Set<string>(),
    publishedMediaKeys: new Set<string>(),
    expiredMediaTickets: [],
    expiredMediaLeases: [],
  };
}

function populateContentAndIo(
  byProject: Map<string, IMutableProjectAcc>,
  rows: { readonly versions: readonly IVersionBlobRow[]; readonly drafts: readonly IDraftSqlRow[]; readonly activeIo: readonly IActiveIoRow[] },
  draftCutoffMs: number,
): void {
  for (const row of rows.versions) {
    byProject.get(row.project_id)?.reachableContentBlobKeys.add(row.blob_key);
  }
  for (const row of rows.drafts) {
    const acc = byProject.get(row.project_id);
    if (!acc) continue;
    const draft: IGcContentDraftRow = {
      projectId: row.project_id,
      resourceId: row.resource_id,
      draftId: row.draft_id,
      blobKey: row.blob_key,
      updatedAtMs: row.updated_at_ms,
    };
    if (row.updated_at_ms < draftCutoffMs) {
      acc.expiredContentDrafts.push(draft);
    } else {
      acc.activeContentDrafts.push(draft);
      acc.reachableContentBlobKeys.add(row.blob_key);
    }
  }
  for (const row of rows.activeIo) {
    const acc = byProject.get(row.project_id);
    if (acc) acc.hasActiveIoOperation = true;
  }
}

function populateMedia(
  byProject: Map<string, IMutableProjectAcc>,
  rows: { readonly tickets: readonly IMediaTicketSqlRow[]; readonly saved: readonly IMediaSavedSqlRow[]; readonly leases: readonly IMediaLeaseSqlRow[] },
  graceCutoffMs: number,
): void {
  for (const row of rows.tickets) {
    const acc = byProject.get(row.project_id);
    if (!acc) continue;
    if (row.expires_at_ms <= graceCutoffMs) {
      acc.expiredMediaTickets.push({
        projectId: row.project_id,
        ticketDigest: row.ticket_digest,
        resourceId: row.resource_id,
        incarnation: row.incarnation,
        stagingKey: row.staging_key,
        expiresAtMs: row.expires_at_ms,
      });
    } else {
      acc.activeMediaStagingKeys.add(row.staging_key);
    }
  }
  for (const row of rows.saved) {
    const acc = byProject.get(row.project_id);
    if (!acc) continue;
    acc.savedMediaKeys.add(row.saved_key);
    if (row.final_key) acc.publishedMediaKeys.add(row.final_key);
  }
  for (const row of rows.leases) {
    const acc = byProject.get(row.project_id);
    if (!acc) continue;
    acc.expiredMediaLeases.push({ projectId: row.project_id, id: row.id, expiresAtMs: row.expires_at_ms });
  }
}

function finalizeAcc(acc: IMutableProjectAcc): IGcProjectSqlState {
  return {
    project: acc.project,
    hasActiveIoOperation: acc.hasActiveIoOperation,
    reachableContentBlobKeys: [...acc.reachableContentBlobKeys].sort(),
    activeContentDrafts: acc.activeContentDrafts,
    expiredContentDrafts: acc.expiredContentDrafts,
    activeMediaStagingKeys: [...acc.activeMediaStagingKeys].sort(),
    savedMediaKeys: [...acc.savedMediaKeys].sort(),
    publishedMediaKeys: [...acc.publishedMediaKeys].sort(),
    expiredMediaTickets: acc.expiredMediaTickets,
    expiredMediaLeases: acc.expiredMediaLeases,
  };
}

/**
 * Reads the complete GC mark-phase SQL state in a constant O(1) number of batched queries
 * (7 queries total, independent of project, page, revision, or media counts).
 */
export class GcMetadataReader {
  static async readSnapshot(db: ISqlDatabase, options: IGcReadMetadataOptions): Promise<IGcSqlSnapshot> {
    const { nowMs, keepRevisions, graceWindowMs, draftTtlMs, projectSubdomain } = options;
    const graceCutoffMs = nowMs - graceWindowMs;
    const draftCutoffMs = Math.min(nowMs - draftTtlMs, graceCutoffMs);

    const projectSql = 'SELECT id, subdomain, status, mode, storage_bucket, storage_prefix, created_at, public_origin, namespace, disabled_distributions, ready '
      + `FROM projects WHERE status != 'deleted'${projectSubdomain ? ' AND subdomain = ?' : ''} ORDER BY subdomain`;
    const projectRows = await (projectSubdomain ? db.prepare(projectSql).bind(projectSubdomain) : db.prepare(projectSql)).all<IProjectSqlRow>();
    if (projectRows.results.length === 0) return { projects: [] };

    const byProject = new Map<string, IMutableProjectAcc>();
    for (const row of projectRows.results) byProject.set(row.id, createAcc(toProjectRecord(row)));

    const filterSql = projectSubdomain ? ' AND p.subdomain = ?' : '';
    const withFilter = (base: unknown[]): unknown[] => (projectSubdomain ? [...base, projectSubdomain] : base);
    const keep = Math.max(1, keepRevisions);

    const [versionsRes, draftsRes, activeIoRes, ticketsRes, savedRes, leasesRes] = await Promise.all([
      db.prepare(
        'WITH ranked AS ('
        + '  SELECT v.project_id, v.resource_id, v.rev, v.blob_key, e.live_rev, '
        + '         ROW_NUMBER() OVER (PARTITION BY v.project_id, v.resource_id ORDER BY v.rev DESC) AS rn '
        + '  FROM project_content_versions v '
        + '  JOIN project_content_entities e ON e.project_id = v.project_id AND e.resource_id = v.resource_id '
        + '  JOIN projects p ON p.id = v.project_id '
        + `  WHERE p.status != 'deleted' AND e.deleted = 0${filterSql}`
        + ') SELECT DISTINCT project_id, blob_key FROM ranked WHERE rev = live_rev OR rn <= ?',
      ).bind(...withFilter([]), keep).all<IVersionBlobRow>(),
      db.prepare(
        'SELECT d.project_id, d.resource_id, d.draft_id, d.blob_key, d.updated_at_ms '
        + `FROM project_content_drafts d JOIN projects p ON p.id = d.project_id WHERE p.status != 'deleted'${filterSql}`,
      ).bind(...withFilter([])).all<IDraftSqlRow>(),
      db.prepare(
        'SELECT DISTINCT o.project_id FROM project_io_operations o '
        // A killed uploader cannot send abandon. After its credential expires, an unclaimed
        // pre-index upload has no remaining writer. Never bypass a pending catalogue or step.
        + `JOIN projects p ON p.id = o.project_id WHERE p.status != 'deleted' AND (
          o.created_at_ms >= ? OR o.state = 'uncertain' OR (o.state = 'active' AND (
            o.permission <> 'code.release' OR o.credential_end_ms > ?
            OR EXISTS (SELECT 1 FROM project_io_catalogues c WHERE c.operation_id = o.operation_id)
            OR EXISTS (SELECT 1 FROM project_io_steps s WHERE s.operation_id = o.operation_id AND s.state <> 'confirmed')
          )))${filterSql}`,
      ).bind(...withFilter([graceCutoffMs, nowMs])).all<IActiveIoRow>(),
      db.prepare(
        'SELECT t.project_id, t.ticket_digest, t.resource_id, t.incarnation, t.staging_key, t.expires_at_ms '
        + `FROM media_upload_tickets t JOIN projects p ON p.id = t.project_id WHERE p.status != 'deleted'${filterSql}`,
      ).bind(...withFilter([])).all<IMediaTicketSqlRow>(),
      db.prepare(
        'SELECT s.project_id, s.saved_key, pub.public_url AS final_key FROM media_saved_resources s '
        + 'JOIN projects p ON p.id = s.project_id '
        + `LEFT JOIN media_resource_publications pub ON pub.project_id = s.project_id AND pub.resource_id = s.resource_id WHERE p.status != 'deleted'${filterSql}`,
      ).bind(...withFilter([])).all<IMediaSavedSqlRow>(),
      db.prepare(
        'SELECT l.project_id, l.id, l.expires_at_ms FROM media_preview_leases l '
        + `JOIN projects p ON p.id = l.project_id WHERE p.status != 'deleted' AND l.expires_at_ms <= ?${filterSql}`,
      ).bind(...withFilter([nowMs])).all<IMediaLeaseSqlRow>(),
    ]);

    populateContentAndIo(byProject, { versions: versionsRes.results, drafts: draftsRes.results, activeIo: activeIoRes.results }, draftCutoffMs);
    populateMedia(byProject, { tickets: ticketsRes.results, saved: savedRes.results, leases: leasesRes.results }, graceCutoffMs);
    return { projects: [...byProject.values()].map(finalizeAcc) };
  }
}

/** Applies planned SQL row sweeps in idempotent batches. */
export class GcMetadataSweeper {
  static async applySqlDeletes(db: ISqlDatabase, plan: IGcSqlDeletePlan): Promise<number> {
    const statements: ISqlStatement[] = [
      ...plan.expiredContentDrafts.map((d) => db.prepare('DELETE FROM project_content_drafts WHERE project_id = ? AND resource_id = ? AND draft_id = ?').bind(d.projectId, d.resourceId, d.draftId)),
      ...plan.expiredMediaTickets.map((t) => db.prepare('DELETE FROM media_upload_tickets WHERE project_id = ? AND ticket_digest = ?').bind(t.projectId, t.ticketDigest)),
      ...plan.expiredMediaLeases.map((l) => db.prepare('DELETE FROM media_preview_leases WHERE project_id = ? AND id = ?').bind(l.projectId, l.id)),
    ];
    if (statements.length === 0) return 0;

    let deleted = 0;
    for (let i = 0; i < statements.length; i += 50) {
      const results = await db.batch(statements.slice(i, i + 50));
      for (const r of results) deleted += r.meta?.changes ?? 0;
    }
    return deleted;
  }
}
