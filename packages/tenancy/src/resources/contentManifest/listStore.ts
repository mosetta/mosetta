import type { TContentKind } from '@mosetta/content';
import { AccessPassPolicy, IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '../../sql';
import { ContentManifestMappers } from './mappers';
import type { IEntityJoinedRow } from './mappers';
import type { IContentListItem } from './recordTypes';
import { ContentManifestValidator } from './validators';

/** List metadata only. Callers must still confirm current access for each ownership tuple. */
export class ContentManifestListStore {
  // Correlate by both project and resource. Independent aggregates avoid a
  // versions × drafts join and read the live route in the same SQLite snapshot.
  static listStatement(filterKind: boolean): string {
    return `SELECT r.*, e.kind AS entity_kind, e.name AS entity_name, e.live_rev, e.next_rev, e.locked,
      e.type AS entity_type, e.endpoint AS entity_endpoint, e.names_json, e.deleted, e.palette_origin_json,
      live.pattern AS live_pattern,
      (SELECT json_group_object(v.rev, v.status) FROM project_content_versions v
        WHERE v.project_id = e.project_id AND v.resource_id = e.resource_id) AS version_map,
      (SELECT json_group_array(json_object('draftId', d.draft_id, 'seq', d.seq, 'baseRev', d.base_rev,
        'createdAt', d.created_at, 'title', d.title, 'pattern', d.pattern)) FROM project_content_drafts d
        WHERE d.project_id = e.project_id AND d.resource_id = e.resource_id) AS draft_list
      FROM project_content_entities e
      JOIN resource_ownership r ON r.project_id = e.project_id AND r.resource_id = e.resource_id
      LEFT JOIN project_content_versions live ON live.project_id = e.project_id
        AND live.resource_id = e.resource_id AND live.rev = e.live_rev
      WHERE e.project_id = ?${filterKind ? ' AND e.kind = ?' : ''} AND e.deleted = 0 AND r.state = 'live'
      ORDER BY e.kind, e.name`;
  }

  constructor(private readonly db: ISqlDatabase) {}

  async listSummaries(projectId: string, kind?: TContentKind): Promise<readonly IContentListItem[]> {
    if (!AccessPassPolicy.text(projectId, 512) || (kind !== undefined && !ContentManifestValidator.isKind(kind))) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const sql = ContentManifestListStore.listStatement(kind !== undefined);
    const args = kind === undefined ? [projectId] : [projectId, kind];
    const rows = await this.db.prepare(sql).bind(...args).all<IEntityJoinedRow & {
      version_map: string; draft_list: string; live_pattern: string | null;
    }>();
    return rows.results.map(row => ({
      ...ContentManifestMappers.headerOf(row, JSON.parse(row.version_map) as IContentListItem['meta']['versions']),
      livePattern: row.live_pattern,
      drafts: JSON.parse(row.draft_list) as IContentListItem['drafts'],
    }));
  }
}
