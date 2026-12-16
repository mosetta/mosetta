import type { ISqlDatabase, ISqlStatement } from '../sql';
import type { IGcDeletedMediaRow, IGcContentDraftRow, IGcExpiredMediaTicketRow, IGcExpiredMediaLeaseRow } from './gcMetadataReader';

export interface IGcSqlDeletePlan {
  readonly deletedMedia?: readonly IGcDeletedMediaRow[];
  readonly expiredContentDrafts: readonly Pick<IGcContentDraftRow, 'projectId' | 'resourceId' | 'draftId'>[];
  readonly expiredMediaTickets: readonly Pick<IGcExpiredMediaTicketRow, 'projectId' | 'ticketDigest'>[];
  readonly expiredMediaLeases: readonly Pick<IGcExpiredMediaLeaseRow, 'projectId' | 'id'>[];
}

/** Applies planned SQL row sweeps in idempotent batches. */
export class GcMetadataSweeper {
  static async applySqlDeletes(db: ISqlDatabase, plan: IGcSqlDeletePlan): Promise<number> {
    const statements: ISqlStatement[] = [
      ...plan.expiredContentDrafts.map((d) => db.prepare('DELETE FROM project_content_drafts WHERE project_id = ? AND resource_id = ? AND draft_id = ?').bind(d.projectId, d.resourceId, d.draftId)),
      ...plan.expiredMediaTickets.map((t) => db.prepare('DELETE FROM media_upload_tickets WHERE project_id = ? AND ticket_digest = ?').bind(t.projectId, t.ticketDigest)),
      ...plan.expiredMediaLeases.map((l) => db.prepare('DELETE FROM media_preview_leases WHERE project_id = ? AND id = ?').bind(l.projectId, l.id)),
    ];
    // Retire receipts only after both physical DELETEs succeeded. Preserve the tombstone
    // so a delayed draft writer cannot resurrect the reference. Reclaim the byte quota.
    if (plan.deletedMedia?.length) {
      const targets = JSON.stringify(plan.deletedMedia);
      for (const table of ['media_resource_publications', 'media_saved_resources']) {
        statements.push(db.prepare(`DELETE FROM ${table} WHERE (project_id, resource_id) IN (
          SELECT m.project_id, m.resource_id FROM json_each(?) j
          JOIN media_library m ON m.project_id=json_extract(j.value,'$.projectId')
            AND m.resource_id=json_extract(j.value,'$.resourceId') AND m.deleted_at=json_extract(j.value,'$.deletedAt')
        )`).bind(targets));
      }
    }
    if (statements.length === 0) return 0;

    let deleted = 0;
    for (let i = 0; i < statements.length; i += 50) {
      const results = await db.batch(statements.slice(i, i + 50));
      for (const r of results) deleted += r.meta?.changes ?? 0;
    }
    return deleted;
  }
}
