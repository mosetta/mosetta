import type { ISqlDatabase } from '../sql';
import { mapListedMediaRow } from './sqlMediaListing';
import type { IMediaListedRow, IRawMediaListRow } from './sqlMediaListing';

export const DEFAULT_MEDIA_PAGE_LIMIT = 48;
export const MAX_MEDIA_PAGE_LIMIT = 100;
const MAX_CANDIDATE_LIMIT = 500;

export interface IMediaPageCursor {
  readonly createdAt: number;
  readonly finalKey: string;
  readonly resourceId: string;
}

export interface IMediaPageQueryOptions {
  readonly limit?: number;
  readonly cursor?: IMediaPageCursor | null;
  readonly kind?: 'image' | 'video' | null;
  readonly publication?: 'published' | 'private' | null;
  readonly unused?: boolean;
  readonly searchPatterns?: readonly string[];
  readonly candidateLimit?: number;
}

export interface IMediaPageResult {
  readonly rows: readonly IMediaListedRow[];
  readonly totalCount: number;
  readonly hasMore: boolean;
  readonly nextCursor: IMediaPageCursor | null;
}

export interface IMediaDimensions {
  readonly resourceId: string;
  readonly width: number;
  readonly height: number;
  readonly aspectRatio: number;
}

const ACTIVE_REFS_CTE = `WITH active_refs AS (
  SELECT DISTINCT json_extract(j.value, '$.resourceId') AS resource_id
  FROM (
    SELECT d.blob_key FROM project_content_drafts d
    JOIN project_content_entities e USING (project_id, resource_id)
    WHERE d.project_id = ? AND e.deleted = 0
    UNION
    SELECT v.blob_key FROM project_content_versions v
    JOIN project_content_entities e USING (project_id, resource_id)
    WHERE v.project_id = ? AND e.deleted = 0 AND v.rev = e.live_rev
  ) active
  JOIN media_blob_refs b ON b.project_id = ? AND b.blob_key = active.blob_key
  JOIN json_each(b.refs_json) j
)`;

const FROM_JOIN = `FROM media_saved_resources s
JOIN resource_ownership o
  ON o.project_id = s.project_id
 AND o.resource_id = s.resource_id
 AND o.incarnation = s.incarnation
 AND o.kind = 'media'
 AND o.state = 'live'
 AND o.scope_id IS NOT NULL
LEFT JOIN media_library m ON m.project_id = s.project_id AND m.resource_id = s.resource_id
LEFT JOIN media_resource_publications p
  ON p.project_id = s.project_id
 AND p.resource_id = s.resource_id
 AND p.incarnation = s.incarnation`;

const SEARCH_HAYSTACK = 'LOWER(COALESCE(m.search_text, \'\') || \' \' || COALESCE(m.title, \'\') || \' \' || COALESCE(m.description, \'\') || \' \' || COALESCE(m.original_name, \'\') || \' \' || s.final_key)';

function buildFilterClauses(
  projectId: string,
  options: IMediaPageQueryOptions,
): { readonly cte: string; readonly cteBinds: unknown[]; readonly where: string; readonly binds: unknown[] } {
  const parts: string[] = ['m.deleted_at IS NULL', 's.project_id = ?'];
  const binds: unknown[] = [projectId];
  let cte = '';
  const cteBinds: unknown[] = [];

  if (options.unused) {
    cte = ACTIVE_REFS_CTE + ' ';
    cteBinds.push(projectId, projectId, projectId);
    parts.push('s.resource_id NOT IN (SELECT resource_id FROM active_refs)');
  }
  if (options.kind === 'image') parts.push('s.content_type LIKE \'image/%\'');
  else if (options.kind === 'video') parts.push('s.content_type LIKE \'video/%\'');

  if (options.publication === 'published') parts.push('p.state = \'published\'');
  else if (options.publication === 'private') parts.push('COALESCE(p.state, \'\') <> \'published\'');

  const patterns = options.searchPatterns?.filter((p) => p.length > 0) ?? [];
  if (patterns.length > 0) {
    parts.push(`EXISTS (SELECT 1 FROM json_each(?) pat WHERE ${SEARCH_HAYSTACK} LIKE pat.value ESCAPE '\\')`);
    binds.push(JSON.stringify(patterns));
  }
  return { cte, cteBinds, where: parts.join(' AND '), binds };
}

/** O(1) SQL cursor-paginated media reader and natural-dimension lookup for 0 CLS SSR. */
export class SqlMediaPage {
  constructor(private readonly db: ISqlDatabase) {}

  async listPage(projectId: string, options: IMediaPageQueryOptions = {}): Promise<IMediaPageResult> {
    const requested = options.candidateLimit ?? options.limit ?? DEFAULT_MEDIA_PAGE_LIMIT;
    const cap = options.candidateLimit ? MAX_CANDIDATE_LIMIT : MAX_MEDIA_PAGE_LIMIT;
    const limit = Math.max(1, Math.min(cap, Math.trunc(requested)));
    const { cte, cteBinds, where, binds } = buildFilterClauses(projectId, options);

    const countRow = await this.db.prepare(`${cte}SELECT COUNT(*) AS total ${FROM_JOIN} WHERE ${where}`)
      .bind(...cteBinds, ...binds)
      .first<{ total: number }>();
    const totalCount = Number(countRow?.total ?? 0);
    if (totalCount === 0) {
      return { rows: [], totalCount: 0, hasMore: false, nextCursor: null };
    }

    const cursor = options.cursor ?? null;
    const cursorClause = cursor
      ? ' AND (COALESCE(m.created_at, 0) < ? OR (COALESCE(m.created_at, 0) = ? AND s.final_key > ?) OR (COALESCE(m.created_at, 0) = ? AND s.final_key = ? AND s.resource_id > ?))'
      : '';
    const cursorBinds = cursor
      ? [cursor.createdAt, cursor.createdAt, cursor.finalKey, cursor.createdAt, cursor.finalKey, cursor.resourceId]
      : [];
    const sql = `${cte}SELECT o.*, s.final_key, s.sha256, s.size, s.content_type,
        p.state AS publication_state, p.public_url, m.original_name, m.created_at, m.title, m.description,
        m.width, m.height, m.aspect_ratio, m.duration_ms, m.thumb_key
      ${FROM_JOIN}
      WHERE ${where}${cursorClause}
      ORDER BY COALESCE(m.created_at, 0) DESC, s.final_key ASC, s.resource_id ASC
      LIMIT ?`;

    const { results } = await this.db.prepare(sql)
      .bind(...cteBinds, ...binds, ...cursorBinds, limit + 1)
      .all<IRawMediaListRow>();

    const hasMore = results.length > limit;
    const sliced = hasMore ? results.slice(0, limit) : results;
    const rows = sliced.map(mapListedMediaRow);
    const last = sliced[sliced.length - 1];
    const nextCursor: IMediaPageCursor | null = hasMore && last
      ? { createdAt: last.created_at ?? 0, finalKey: last.final_key, resourceId: last.resource_id }
      : null;

    return { rows, totalCount, hasMore, nextCursor };
  }

  /** Batch lookup of natural image dimensions for SSR 0 CLS injection (1 SQL query). */
  async findDimensions(
    projectId: string,
    lookup: { readonly resourceIds?: readonly string[]; readonly publicUrls?: readonly string[] },
  ): Promise<ReadonlyMap<string, IMediaDimensions>> {
    const ids = [...new Set(lookup.resourceIds ?? [])].slice(0, 200);
    const urls = [...new Set(lookup.publicUrls ?? [])].slice(0, 200);
    if (ids.length === 0 && urls.length === 0) return new Map();

    const clauses: string[] = [];
    const binds: unknown[] = [projectId];
    if (ids.length > 0) {
      clauses.push('m.resource_id IN (SELECT value FROM json_each(?))');
      binds.push(JSON.stringify(ids));
    }
    if (urls.length > 0) {
      clauses.push('p.public_url IN (SELECT value FROM json_each(?))');
      binds.push(JSON.stringify(urls));
    }
    const { results } = await this.db.prepare(
      `SELECT m.resource_id, m.width, m.height, m.aspect_ratio, p.public_url
       FROM media_library m
       LEFT JOIN media_resource_publications p
         ON p.project_id = m.project_id AND p.resource_id = m.resource_id AND p.state = 'published'
       WHERE m.project_id = ? AND m.deleted_at IS NULL
         AND m.width IS NOT NULL AND m.height IS NOT NULL
         AND (${clauses.join(' OR ')})`,
    ).bind(...binds).all<{
      resource_id: string;
      width: number;
      height: number;
      aspect_ratio: number | null;
      public_url: string | null;
    }>();

    const map = new Map<string, IMediaDimensions>();
    for (const row of results) {
      const dims: IMediaDimensions = {
        resourceId: row.resource_id,
        width: row.width,
        height: row.height,
        aspectRatio: row.aspect_ratio ?? row.width / row.height,
      };
      map.set(row.resource_id, dims);
      if (row.public_url) map.set(row.public_url, dims);
    }
    return map;
  }
}
