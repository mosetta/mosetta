import type { IMediaResourceTarget } from '@mosetta/content/media';
import { IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import { ContentManifestGuard } from './contentManifest/guard';
import type { IResourceAuthorityCheck, IResourceOwnership } from './model';
import { RESOURCE_SQL_NOW } from './reserveSql';
import { SqlResourceOwnership } from './sqlOwnership';
import type { IResourceOwnershipRow } from './sqlOwnership';

export const MEDIA_REF_INDEX_VERSION = 3;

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

export interface IMediaMetadataMutation {
  readonly title: string;
  readonly description: string;
  readonly width?: number | null;
  readonly height?: number | null;
  readonly aspectRatio?: number | null;
  readonly durationMs?: number | null;
  readonly thumbKey?: string | null;
  readonly searchText?: string;
}

export interface IMediaUrlResolutionInput {
  readonly resourceIds?: readonly string[];
  readonly publicUrls?: readonly string[];
  readonly finalKeys?: readonly string[];
  readonly sha256s?: readonly string[];
}

export interface IMediaResolvedLookup extends IMediaResourceTarget {
  readonly sha256: string;
  readonly finalKey: string;
  readonly publicUrl: string | null;
}

interface IMediaDocumentRow extends IResourceOwnershipRow {
  readonly name: string;
  readonly kind: 'pages' | 'prefabs';
  readonly draft_id: string | null;
  readonly blob_key: string;
  readonly historical: number;
  readonly refs_json: string | null;
  readonly index_version: number | null;
}

const DOCS_CTE = `WITH docs AS (
  SELECT d.project_id, d.resource_id, d.blob_key, d.draft_id, d.updated_at_ms, 0 AS historical
  FROM project_content_drafts d WHERE d.project_id=?
  UNION ALL
  SELECT v.project_id, v.resource_id, v.blob_key, NULL, 0, v.rev IS NOT e.live_rev
  FROM project_content_versions v JOIN project_content_entities e USING (project_id, resource_id)
  WHERE v.project_id=?
)`;

const DOCUMENTS = `${DOCS_CTE}
SELECT o.*, e.name, d.draft_id, d.blob_key, d.historical, b.refs_json, b.index_version
FROM docs d JOIN project_content_entities e USING (project_id,resource_id)
JOIN resource_ownership o USING (project_id,resource_id)
LEFT JOIN media_blob_refs b USING (project_id,blob_key)
WHERE e.deleted=0 AND o.state='live'
ORDER BY d.updated_at_ms DESC`;

const UNINDEXED_DOCUMENTS = `${DOCS_CTE}
SELECT o.*, e.name, d.draft_id, d.blob_key, d.historical, b.refs_json, b.index_version
FROM docs d JOIN project_content_entities e USING (project_id,resource_id)
JOIN resource_ownership o USING (project_id,resource_id)
LEFT JOIN media_blob_refs b USING (project_id,blob_key)
WHERE e.deleted=0 AND o.state='live' AND (b.refs_json IS NULL OR b.index_version < ${MEDIA_REF_INDEX_VERSION})
ORDER BY d.historical ASC, d.updated_at_ms DESC`;

const USAGES_FOR_RESOURCES = `${DOCS_CTE}
SELECT o.*, e.name, d.draft_id, d.blob_key, d.historical, b.refs_json, b.index_version
FROM docs d JOIN project_content_entities e USING (project_id,resource_id)
JOIN resource_ownership o USING (project_id,resource_id)
JOIN media_blob_refs b USING (project_id,blob_key)
WHERE e.deleted=0 AND o.state='live' AND b.index_version >= ${MEDIA_REF_INDEX_VERSION}
  AND EXISTS (
    SELECT 1 FROM json_each(b.refs_json) j
    WHERE json_extract(j.value, '$.resourceId') IN (SELECT value FROM json_each(?))
  )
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
WHERE b.refs_json IS NULL OR b.index_version < ${MEDIA_REF_INDEX_VERSION} OR EXISTS (
  SELECT 1 FROM json_each(b.refs_json) j
  WHERE json_extract(j.value,'$.resourceId')=? AND json_extract(j.value,'$.incarnation')=?
)`;

function mapDocumentRow(row: IMediaDocumentRow): IMediaDocument {
  const refs = row.refs_json !== null && (row.index_version ?? 0) >= MEDIA_REF_INDEX_VERSION
    ? JSON.parse(row.refs_json) as IMediaResourceTarget[]
    : null;
  return {
    ownership: SqlResourceOwnership.of(row),
    name: row.name,
    kind: row.kind,
    blobKey: row.blob_key,
    draftId: row.draft_id,
    historical: row.historical === 1,
    refs,
  };
}

/** Root-only metadata, immutable reference index and guarded mutations. */
export class SqlMediaLibrary {
  constructor(private readonly db: ISqlDatabase) {}

  async documents(projectId: string): Promise<IMediaDocument[]> {
    const { results } = await this.db.prepare(DOCUMENTS).bind(projectId, projectId).all<IMediaDocumentRow>();
    return results.map(mapDocumentRow);
  }

  /** Returns only documents whose blob has not yet been indexed at the current schema version. */
  async unindexedDocuments(projectId: string): Promise<IMediaDocument[]> {
    const { results } = await this.db.prepare(UNINDEXED_DOCUMENTS).bind(projectId, projectId).all<IMediaDocumentRow>();
    return results.map(mapDocumentRow);
  }

  /** Returns only documents referencing any of the given media resourceIds (O(1) SQL). */
  async usagesForResources(projectId: string, resourceIds: readonly string[]): Promise<IMediaDocument[]> {
    if (resourceIds.length === 0) return [];
    const { results } = await this.db.prepare(USAGES_FOR_RESOURCES)
      .bind(projectId, projectId, JSON.stringify(resourceIds))
      .all<IMediaDocumentRow>();
    return results.map(mapDocumentRow);
  }

  /** Resolves candidate publicUrls, finalKeys, sha256s, and resourceIds to live media targets in one SQL query. */
  async resolveMediaUrls(projectId: string, input: IMediaUrlResolutionInput): Promise<readonly IMediaResourceTarget[]> {
    const rows = await this.resolveMediaLookup(projectId, input);
    return rows.map(({ resourceId, incarnation }) => ({ resourceId, incarnation }));
  }

  /** Batch lookup returning keys so callers can map resolved targets back to multiple documents with 1 SQL query. */
  async resolveMediaLookup(projectId: string, input: IMediaUrlResolutionInput): Promise<readonly IMediaResolvedLookup[]> {
    const pairs: [string, readonly string[] | undefined][] = [
      ['s.resource_id IN (SELECT value FROM json_each(?))', input.resourceIds],
      ['p.public_url IN (SELECT value FROM json_each(?))', input.publicUrls],
      ['s.final_key IN (SELECT value FROM json_each(?))', input.finalKeys],
      ['s.sha256 IN (SELECT value FROM json_each(?))', input.sha256s],
    ];
    const clauses: string[] = [];
    const binds: unknown[] = [projectId];
    for (const [clause, values] of pairs) {
      const unique = [...new Set(values ?? [])].slice(0, 500);
      if (!unique.length) continue;
      clauses.push(clause);
      binds.push(JSON.stringify(unique));
    }
    if (!clauses.length) return [];
    const { results } = await this.db.prepare(
      `SELECT DISTINCT s.resource_id, s.incarnation, s.sha256, s.final_key, p.public_url
       FROM media_saved_resources s
       JOIN resource_ownership o
         ON o.project_id = s.project_id AND o.resource_id = s.resource_id AND o.incarnation = s.incarnation
        AND o.kind = 'media' AND o.state = 'live' AND o.scope_id IS NOT NULL
       LEFT JOIN media_library m ON m.project_id = s.project_id AND m.resource_id = s.resource_id
       LEFT JOIN media_resource_publications p
         ON p.project_id = s.project_id AND p.resource_id = s.resource_id AND p.incarnation = s.incarnation
       WHERE s.project_id = ? AND m.deleted_at IS NULL AND (${clauses.join(' OR ')})`,
    ).bind(...binds).all<{
      resource_id: string;
      incarnation: string;
      sha256: string;
      final_key: string;
      public_url: string | null;
    }>();

    return results.map((row) => ({
      resourceId: row.resource_id,
      incarnation: row.incarnation,
      sha256: row.sha256,
      finalKey: row.final_key,
      publicUrl: row.public_url,
    }));
  }

  async readThumbKey(projectId: string, resourceId: string): Promise<{
    readonly thumbKey: string | null;
    readonly width: number | null;
    readonly height: number | null;
    readonly aspectRatio: number | null;
  } | null> {
    const row = await this.db.prepare(
      'SELECT thumb_key, width, height, aspect_ratio FROM media_library WHERE project_id = ? AND resource_id = ? AND deleted_at IS NULL',
    ).bind(projectId, resourceId).first<{
      thumb_key: string | null;
      width: number | null;
      height: number | null;
      aspect_ratio: number | null;
    }>();
    if (!row) return null;
    return { thumbKey: row.thumb_key, width: row.width, height: row.height, aspectRatio: row.aspect_ratio };
  }

  async index(projectId: string, entries: readonly IMediaBlobIndex[]): Promise<void> {
    if (!entries.length) return;
    await this.db.prepare(`INSERT INTO media_blob_refs(project_id,blob_key,refs_json,index_version)
      SELECT ?,json_extract(value,'$.blobKey'),json_extract(value,'$.refs'),${MEDIA_REF_INDEX_VERSION} FROM json_each(?) WHERE true
      ON CONFLICT(project_id,blob_key) DO UPDATE SET
        refs_json=excluded.refs_json,
        index_version=excluded.index_version
      WHERE media_blob_refs.index_version < excluded.index_version`)
      .bind(projectId, JSON.stringify(entries)).run();
  }

  async mutate(
    check: IResourceAuthorityCheck,
    ownership: IResourceOwnership,
    metadata: IMediaMetadataMutation | null,
  ): Promise<boolean> {
    const { projectId, resourceId, incarnation, accessVersion, scopeId } = ownership;
    const guard = new ContentManifestGuard(this.db);
    const auth = JSON.stringify(check);
    const ownershipGate = this.db.prepare(`INSERT INTO project_io_assert(required) SELECT NULL WHERE NOT EXISTS (
      SELECT 1 FROM resource_ownership o JOIN media_saved_resources s USING (project_id,resource_id,incarnation)
      WHERE o.project_id=? AND o.resource_id=? AND o.incarnation=? AND o.kind='media'
        AND o.state='live' AND o.access_version=? AND o.scope_id=?
    )`).bind(projectId, resourceId, incarnation, accessVersion, scopeId);
    const edit = metadata ? this.buildEditStatement(projectId, resourceId, metadata) : null;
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

  private buildEditStatement(projectId: string, resourceId: string, metadata: IMediaMetadataMutation) {
    const searchText = (metadata.searchText ?? `${metadata.title} ${metadata.description}`).toLowerCase();
    return this.db.prepare(`INSERT INTO media_library(
        project_id,resource_id,title,description,width,height,aspect_ratio,duration_ms,thumb_key,search_text
      ) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(project_id,resource_id) DO UPDATE SET
        title=excluded.title,
        description=excluded.description,
        width=COALESCE(excluded.width, media_library.width),
        height=COALESCE(excluded.height, media_library.height),
        aspect_ratio=COALESCE(excluded.aspect_ratio, media_library.aspect_ratio),
        duration_ms=COALESCE(excluded.duration_ms, media_library.duration_ms),
        thumb_key=COALESCE(excluded.thumb_key, media_library.thumb_key),
        search_text=LOWER(excluded.title || ' ' || excluded.description || ' ' || COALESCE(media_library.original_name, ''))
      WHERE deleted_at IS NULL`)
      .bind(
        projectId,
        resourceId,
        metadata.title,
        metadata.description,
        metadata.width ?? null,
        metadata.height ?? null,
        metadata.aspectRatio ?? null,
        metadata.durationMs ?? null,
        metadata.thumbKey ?? null,
        searchText,
      );
  }
}
