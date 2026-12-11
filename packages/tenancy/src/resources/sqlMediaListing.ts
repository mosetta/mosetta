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
  readonly sha256: string;
  readonly size: number;
  readonly type: string;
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
}

interface IRawMediaListRow extends IResourceOwnershipRow {
  readonly final_key: string;
  readonly sha256: string;
  readonly size: number;
  readonly content_type: string;
  readonly publication_state: string | null;
  readonly public_url: string | null;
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
        p.state AS publication_state, p.public_url
      FROM media_saved_resources s
      JOIN resource_ownership o
        ON o.project_id = s.project_id
       AND o.resource_id = s.resource_id
       AND o.incarnation = s.incarnation
       AND o.kind = 'media'
       AND o.state = 'live'
       AND o.scope_id IS NOT NULL
      LEFT JOIN media_resource_publications p
        ON p.project_id = s.project_id
       AND p.resource_id = s.resource_id
       AND p.incarnation = s.incarnation
      WHERE s.project_id = ?${hasHash ? ' AND s.sha256 = ?' : ''}
      ORDER BY s.final_key ASC, s.resource_id ASC
      LIMIT ?`;
    const stmt = hasHash
      ? this.db.prepare(sql).bind(projectId, options.sha256, limit)
      : this.db.prepare(sql).bind(projectId, limit);
    const { results } = await stmt.all<IRawMediaListRow>();
    return results.map((row) => ({
      ownership: SqlResourceOwnership.of(row),
      asset: {
        resourceId: row.resource_id,
        incarnation: row.incarnation,
        finalKey: row.final_key,
        sha256: row.sha256,
        size: row.size,
        type: row.content_type,
      },
      published: row.publication_state === 'published',
      publicUrl: row.publication_state === 'published' ? row.public_url : null,
    }));
  }
}
