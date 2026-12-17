import type { ISqlDatabase } from '../sql';
import type { IResourceOwnership } from './model';
import { SqlResourceOwnership } from './sqlOwnership';
import type { IResourceOwnershipRow } from './sqlOwnership';

const DEFAULT_MEDIA_LIST_LIMIT = 500;
const MAX_MEDIA_LIST_LIMIT = 1000;

export interface IMediaListedAsset {
  readonly resourceId: string;
  readonly incarnation: string;
  readonly finalKey: string;
  readonly originalName: string;
  readonly createdAt: number;
  readonly title: string;
  readonly description: string;
  readonly sha256: string;
  readonly size: number;
  readonly type: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly aspectRatio: number | null;
  readonly durationMs: number | null;
  readonly thumbKey: string | null;
}

export interface IMediaListedRow {
  readonly ownership: IResourceOwnership;
  readonly asset: IMediaListedAsset;
  readonly published: boolean;
  readonly publicUrl: string | null;
}

export interface IMediaListQueryOptions {
  readonly sha256?: string;
  readonly limit?: number;
  readonly resourceIds?: readonly string[];
  readonly all?: boolean;
}

export interface IRawMediaListRow extends IResourceOwnershipRow {
  readonly final_key: string;
  readonly original_name: string | null;
  readonly created_at: number | null;
  readonly title: string | null;
  readonly description: string | null;
  readonly sha256: string;
  readonly size: number;
  readonly content_type: string;
  readonly publication_state: string | null;
  readonly public_url: string | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly aspect_ratio: number | null;
  readonly duration_ms: number | null;
  readonly thumb_key: string | null;
}

// Before library metadata was recorded, only the timestamp and normalized slug survived.
export function mediaMetadataOf(row: IRawMediaListRow): {
  readonly originalName: string;
  readonly title: string;
  readonly description: string;
  readonly createdAt: number;
} {
  const leaf = row.final_key.split('/').pop() || row.final_key;
  const stamp = /^([a-z0-9]+)-(.+)$/.exec(leaf);
  const originalName = row.original_name ?? stamp?.[2] ?? leaf;
  const base = originalName.replace(/\.[^.]*$/, '').replace(/[-_]+/g, ' ').trim();
  return {
    originalName,
    title: row.title ?? (base || originalName),
    description: row.description ?? '',
    createdAt: row.created_at ?? (stamp ? parseInt(stamp[1], 36) : 0),
  };
}

export function mapListedMediaRow(row: IRawMediaListRow): IMediaListedRow {
  return {
    ownership: SqlResourceOwnership.of(row),
    asset: {
      resourceId: row.resource_id,
      incarnation: row.incarnation,
      finalKey: row.final_key,
      ...mediaMetadataOf(row),
      sha256: row.sha256,
      size: row.size,
      type: row.content_type,
      width: row.width ?? null,
      height: row.height ?? null,
      aspectRatio: row.aspect_ratio ?? null,
      durationMs: row.duration_ms ?? null,
      thumbKey: row.thumb_key ?? null,
    },
    published: row.publication_state === 'published',
    publicUrl: row.publication_state === 'published' ? row.public_url : null,
  };
}

/**
 * Project-scoped SQL reader for saved media assets joined with live ownership and publication state.
 * Callers must filter returned ownership tuples through `SqlResourceReadGuard.confirmBatch` (O(1) SQL).
 */
export class SqlMediaListing {
  constructor(private readonly db: ISqlDatabase) {}

  async listByProject(
    projectId: string,
    options: IMediaListQueryOptions = {},
  ): Promise<readonly IMediaListedRow[]> {
    const requestedLimit = options.limit ?? DEFAULT_MEDIA_LIST_LIMIT;
    const limit = Math.max(1, Math.min(MAX_MEDIA_LIST_LIMIT, Math.trunc(requestedLimit)));
    const hasHash = typeof options.sha256 === 'string' && options.sha256.length > 0;
    const sql = `SELECT o.*, s.final_key, s.sha256, s.size, s.content_type,
        p.state AS publication_state, p.public_url, m.original_name, m.created_at, m.title, m.description,
        m.width, m.height, m.aspect_ratio, m.duration_ms, m.thumb_key
      FROM media_saved_resources s
      JOIN resource_ownership o
        ON o.project_id = s.project_id
       AND o.resource_id = s.resource_id
       AND o.incarnation = s.incarnation
       AND o.kind = 'media'
       AND o.state = 'live'
       AND o.scope_id IS NOT NULL
      LEFT JOIN media_library m ON m.project_id=s.project_id AND m.resource_id=s.resource_id
      LEFT JOIN media_resource_publications p
        ON p.project_id = s.project_id
       AND p.resource_id = s.resource_id
       AND p.incarnation = s.incarnation
      WHERE m.deleted_at IS NULL AND s.project_id = ?${hasHash ? ' AND s.sha256 = ?' : ''}
        ${options.resourceIds ? 'AND s.resource_id IN (SELECT value FROM json_each(?))' : ''}
      ORDER BY s.final_key ASC, s.resource_id ASC
      LIMIT ?`;
    const stmt = this.db.prepare(sql).bind(
      projectId, ...(hasHash ? [options.sha256] : []),
      ...(options.resourceIds ? [JSON.stringify(options.resourceIds)] : []), options.all ? -1 : limit,
    );
    const { results } = await stmt.all<IRawMediaListRow>();
    return results.map(mapListedMediaRow);
  }
}
