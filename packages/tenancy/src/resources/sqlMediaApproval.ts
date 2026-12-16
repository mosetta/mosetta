import type { ISqlDatabase } from '../sql';
import type { IResourceAuthorityCheck, IResourceOwnership } from './model';
import type { IMediaSavedRecord } from './mediaResourceModel';
import { assetOf, AUTHORITY_GATE_SQL } from './sqlMediaResources';

interface IRelease {
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
  readonly savedVersion: string;
  readonly sha256: string;
  readonly copyDigest: string;
  readonly publicUrl: string;
  readonly operationId: string;
}

// Pin the document and every media ownership in the same commit as the durable decisions.
// A failed assertion rolls back the entire batch before any public writes.
const DRAFT_GATE = `INSERT INTO project_io_assert(required)
SELECT NULL WHERE NOT EXISTS (
  SELECT 1 FROM project_content_drafts d
  JOIN resource_ownership o USING(project_id, resource_id)
  WHERE d.project_id=? AND d.resource_id=? AND d.draft_id=? AND d.seq=? AND d.blob_key=?
    AND o.incarnation=? AND o.access_version=? AND o.state='live'
)`;

const FILE_GATE = `INSERT INTO project_io_assert(required)
SELECT NULL FROM json_each(?) j WHERE NOT EXISTS (
  SELECT 1 FROM media_saved_resources s
  JOIN resource_ownership o USING(project_id,resource_id,incarnation)
  LEFT JOIN media_resource_publications p USING(project_id,resource_id,incarnation)
  WHERE s.project_id=? AND s.resource_id=json_extract(j.value,'$.resourceId')
    AND s.incarnation=json_extract(j.value,'$.incarnation') AND s.saved_version=json_extract(j.value,'$.savedVersion')
    AND s.sha256=json_extract(j.value,'$.sha256')
    AND o.state='live' AND o.kind='media' AND o.scope_id IS NOT NULL AND o.access_version=json_extract(j.value,'$.accessVersion')
    AND (p.state IS NULL OR (p.state='sealed' AND p.copy_digest=json_extract(j.value,'$.copyDigest')
      AND p.public_url=json_extract(j.value,'$.publicUrl')))
)`;

const SEAL = `INSERT INTO media_resource_publications
  (project_id,resource_id,incarnation,operation_id,copy_digest,public_url,state)
  SELECT ?,json_extract(value,'$.resourceId'),json_extract(value,'$.incarnation'),json_extract(value,'$.operationId'),
    json_extract(value,'$.copyDigest'),json_extract(value,'$.publicUrl'),'sealed'
  FROM json_each(?) WHERE true ON CONFLICT(project_id,resource_id) DO NOTHING`;

/** Bulk media release ledger. Existing sealed copies remain retryable after a storage interruption. */
export class SqlMediaApproval {
  constructor(private readonly db: ISqlDatabase) {}

  async saved(projectId: string, ids: readonly string[]): Promise<IMediaSavedRecord[]> {
    const { results } = await this.db.prepare(`SELECT * FROM media_saved_resources WHERE project_id=?
      AND resource_id IN (SELECT value FROM json_each(?))`).bind(projectId, JSON.stringify(ids)).all<Record<string, unknown>>();
    return results.map(assetOf);
  }

  async seal(check: IResourceAuthorityCheck, plan: {
    page: IResourceOwnership; draft: { draftId: string; seq: number; blobKey: string };
  }, files: readonly IRelease[]): Promise<void> {
    const { page, draft } = plan;
    const data = JSON.stringify(files);
    await this.db.batch([
      this.db.prepare(AUTHORITY_GATE_SQL).bind(JSON.stringify(check), '{}', '', JSON.stringify(check.proof), page.projectId),
      this.db.prepare(DRAFT_GATE).bind(page.projectId, page.resourceId, draft.draftId, draft.seq, draft.blobKey, page.incarnation, page.accessVersion),
      this.db.prepare(FILE_GATE).bind(data, page.projectId),
      this.db.prepare(SEAL).bind(page.projectId, data),
    ]);
  }

  async finish(projectId: string, copies: readonly { resourceId: string; copyDigest: string; version: string; digest: string }[]): Promise<void> {
    if (!copies.length) return;
    await this.db.prepare(`UPDATE media_resource_publications AS p
      SET state='published', public_version=json_extract(j.value,'$.version'), request_digest=json_extract(j.value,'$.digest')
      FROM json_each(?) j WHERE p.project_id=? AND p.state='sealed'
      AND p.resource_id=json_extract(j.value,'$.resourceId') AND p.copy_digest=json_extract(j.value,'$.copyDigest')`)
      .bind(JSON.stringify(copies), projectId).run();
  }
}
