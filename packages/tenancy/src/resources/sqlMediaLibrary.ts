import type { IMediaResourceTarget } from '@mosetta/content/media';
import { IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import { ContentManifestGuard } from './contentManifest/guard';
import type { IResourceAuthorityCheck, IResourceOwnership } from './model';
import { RESOURCE_SQL_NOW } from './reserveSql';
import { SqlResourceOwnership } from './sqlOwnership';
import type { IResourceOwnershipRow } from './sqlOwnership';

export interface IMediaBlobIndex {
  readonly blobKey: string;
  readonly refs: readonly IMediaResourceTarget[];
}

export interface IMediaDocument {
  readonly ownership: IResourceOwnership;
  readonly name: string;
  readonly kind: 'pages' | 'prefabs';
  readonly blobKey: string;
  readonly draftId: string | null;
  readonly historical: boolean;
  readonly refs: readonly IMediaResourceTarget[] | null;
}

interface IMediaDocumentRow extends IResourceOwnershipRow {
  readonly name: string;
  readonly kind: 'pages' | 'prefabs';
  readonly draft_id: string | null;
  readonly blob_key: string;
  readonly historical: number;
  readonly refs_json: string | null;
}

const DOCUMENTS = `WITH docs AS (
  SELECT d.project_id, d.resource_id, d.blob_key, d.draft_id, d.updated_at_ms, 0 AS historical
  FROM project_content_drafts d WHERE d.project_id=?
  UNION ALL
  SELECT v.project_id, v.resource_id, v.blob_key, NULL, 0, v.rev IS NOT e.live_rev
  FROM project_content_versions v JOIN project_content_entities e USING (project_id, resource_id)
  WHERE v.project_id=?
)
SELECT o.*, e.name, d.draft_id, d.blob_key, d.historical, b.refs_json
FROM docs d JOIN project_content_entities e USING (project_id,resource_id)
JOIN resource_ownership o USING (project_id,resource_id)
LEFT JOIN media_blob_refs b USING (project_id,blob_key)
WHERE e.deleted=0 AND o.state='live'
ORDER BY d.updated_at_ms DESC`;

// Repeat against the primary manifest in the delete transaction. Any new, unindexed
// draft/revision is a conflict, even if its owner cannot be shown to the caller.
const BLOCKED = `SELECT 1 FROM (
  SELECT d.blob_key FROM project_content_drafts d JOIN project_content_entities e USING (project_id,resource_id)
  WHERE d.project_id=? AND e.deleted=0
  UNION ALL
  SELECT v.blob_key FROM project_content_versions v JOIN project_content_entities e USING (project_id,resource_id)
  WHERE v.project_id=? AND e.deleted=0 AND v.rev=e.live_rev
) active LEFT JOIN media_blob_refs b ON b.project_id=? AND b.blob_key=active.blob_key
WHERE b.refs_json IS NULL OR EXISTS (
  SELECT 1 FROM json_each(b.refs_json) j
  WHERE json_extract(j.value,'$.resourceId')=? AND json_extract(j.value,'$.incarnation')=?
)`;

/** Root-only metadata, immutable reference index and guarded mutations. */
export class SqlMediaLibrary {
  constructor(private readonly db: ISqlDatabase) {}

  async documents(projectId: string): Promise<IMediaDocument[]> {
    const { results } = await this.db.prepare(DOCUMENTS).bind(projectId, projectId).all<IMediaDocumentRow>();
    return results.map((row) => ({
      ownership: SqlResourceOwnership.of(row),
      name: row.name,
      kind: row.kind,
      blobKey: row.blob_key,
      draftId: row.draft_id,
      historical: row.historical === 1,
      refs: row.refs_json ? JSON.parse(row.refs_json) as IMediaResourceTarget[] : null,
    }));
  }

  async index(projectId: string, entries: readonly IMediaBlobIndex[]): Promise<void> {
    if (!entries.length) return;
    await this.db.prepare(`INSERT OR IGNORE INTO media_blob_refs(project_id,blob_key,refs_json)
      SELECT ?,json_extract(value,'$.blobKey'),json_extract(value,'$.refs') FROM json_each(?)`)
      .bind(projectId, JSON.stringify(entries)).run();
  }

  async mutate(
    check: IResourceAuthorityCheck,
    ownership: IResourceOwnership,
    metadata: { title: string; description: string } | null,
  ): Promise<boolean> {
    const { projectId, resourceId, incarnation, accessVersion, scopeId } = ownership;
    const guard = new ContentManifestGuard(this.db);
    const auth = JSON.stringify(check);
    const ownershipGate = this.db.prepare(`INSERT INTO project_io_assert(required) SELECT NULL WHERE NOT EXISTS (
      SELECT 1 FROM resource_ownership o JOIN media_saved_resources s USING (project_id,resource_id,incarnation)
      WHERE o.project_id=? AND o.resource_id=? AND o.incarnation=? AND o.kind='media'
        AND o.state='live' AND o.access_version=? AND o.scope_id=?
    )`).bind(projectId, resourceId, incarnation, accessVersion, scopeId);
    const edit = metadata && this.db.prepare(`INSERT INTO media_library(project_id,resource_id,title,description)
      VALUES (?,?,?,?) ON CONFLICT(project_id,resource_id) DO UPDATE SET
      title=excluded.title,description=excluded.description WHERE deleted_at IS NULL`)
      .bind(projectId, resourceId, metadata.title, metadata.description);
    try {
      await this.db.batch([
        guard.authorityGate(auth, projectId),
        ownershipGate,
        ...(edit ? [edit, guard.assertChanged()] : [
          this.db.prepare(`INSERT INTO media_library(project_id,resource_id,deleted_at)
            SELECT ?,?,${RESOURCE_SQL_NOW} WHERE NOT EXISTS (${BLOCKED})
            AND NOT EXISTS (SELECT 1 FROM media_resource_publications WHERE project_id=? AND resource_id=? AND state='sealed')
            ON CONFLICT(project_id,resource_id) DO UPDATE SET deleted_at=excluded.deleted_at WHERE deleted_at IS NULL`)
            .bind(projectId, resourceId, projectId, projectId, projectId, resourceId, incarnation, projectId, resourceId),
          guard.assertChanged(),
          this.db.prepare(`UPDATE resource_ownership SET state='tombstone',scope_id=NULL,access_version=access_version+1
            WHERE project_id=? AND resource_id=?`).bind(projectId, resourceId),
          guard.assertChanged(),
        ]),
      ]);
      return true;
    } catch (error) {
      if (!ContentManifestGuard.isBatchGuardError(error)) throw error;
      if (!await guard.isAuthorityLive(auth, projectId)) throw new IdentityError('FORBIDDEN');
      return false;
    }
  }
}
