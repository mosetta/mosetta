import { EMPTY_ROOTS, parseRoots, sortManifestRoutes } from '@mosetta/content';
import type { TContentKind, ISiteManifest, ISiteManifestPrefab, ISiteManifestRoute } from '@mosetta/content';
import { AccessPassPolicy, IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '../../sql';
import { ContentManifestMappers } from './mappers';
import type { IDraftRow, IEntityJoinedRow, IHeadRow, ILiveManifestRow, IVersionRow } from './mappers';
import type { IContentDraftRecord, IContentEntityRecord, IContentHeadRecord, IContentVersionRecord } from './recordTypes';
import { ContentManifestValidator } from './validators';

type TManifestSnapshotRow
  = ({ source: 'head' } & Pick<IHeadRow, 'revision' | 'generation' | 'config_json' | 'icon_tag' | 'icon_type'>)
  | ({ source: 'entry' } & ILiveManifestRow)
  | { source: 'gone'; pattern: string };

// Each SELECT shares the same SQLite snapshot, including over a network database.
const MANIFEST_SNAPSHOT = `WITH target(id) AS (VALUES (?))
SELECT 'head' AS source, revision, generation, config_json, icon_tag, icon_type,
  NULL AS kind, NULL AS name, NULL AS live_rev, NULL AS type, NULL AS endpoint,
  NULL AS blob_key, NULL AS pattern, NULL AS roots_entry_json
FROM project_content_heads WHERE project_id = (SELECT id FROM target)
UNION ALL
SELECT 'entry', NULL, NULL, NULL, NULL, NULL,
  e.kind, e.name, e.live_rev, e.type, e.endpoint, v.blob_key, v.pattern, v.roots_entry_json
FROM project_content_entities e
JOIN project_content_versions v ON v.project_id = e.project_id AND v.resource_id = e.resource_id AND v.rev = e.live_rev
WHERE e.project_id = (SELECT id FROM target) AND e.deleted = 0 AND e.live_rev IS NOT NULL
UNION ALL
SELECT 'gone', NULL, NULL, NULL, NULL, NULL,
  NULL, NULL, NULL, NULL, NULL, NULL, pattern, NULL
FROM project_content_gone WHERE project_id = (SELECT id FROM target)
ORDER BY kind, name`;

function isPrivateRootsHint(raw: unknown): boolean {
  return Boolean(raw && typeof raw === 'object' && !Array.isArray(raw) && (raw as { private?: unknown }).private === true);
}

/** Read-only SQLite assembly for site manifests, heads, entities, drafts, versions, and live routes. */
export class ContentManifestReadStore {
  constructor(private readonly db: ISqlDatabase) {}

  private assembleLiveEntries(liveRows: readonly ILiveManifestRow[]): {
    readonly routes: ISiteManifestRoute[];
    readonly prefabs: Record<string, ISiteManifestPrefab>;
    readonly pageRoots: Record<string, unknown>;
    readonly prefabRoots: Record<string, unknown>;
  } {
    const routes: ISiteManifestRoute[] = [];
    const prefabs: Record<string, ISiteManifestPrefab> = {};
    const pageRoots: Record<string, unknown> = {};
    const prefabRoots: Record<string, unknown> = {};

    for (const row of liveRows) {
      const rootsHint = ContentManifestMappers.parseRawJson(row.roots_entry_json);
      if (row.kind === 'pages') {
        if (typeof row.pattern === 'string' && row.pattern.startsWith('/')) {
          routes.push({
            pattern: row.pattern,
            name: row.name,
            rev: row.live_rev,
            blob: row.blob_key,
            ...(row.endpoint ? { endpoint: row.endpoint } : {}),
            ...(isPrivateRootsHint(rootsHint) ? { private: true } : {}),
          });
        }
        if (rootsHint !== undefined) pageRoots[row.name] = rootsHint;
      } else {
        prefabs[row.name] = {
          rev: row.live_rev,
          blob: row.blob_key,
          ...(row.type ? { type: row.type } : {}),
          ...(row.endpoint ? { endpoint: row.endpoint } : {}),
        };
        if (rootsHint !== undefined) prefabRoots[row.name] = rootsHint;
      }
    }
    return { routes, prefabs, pageRoots, prefabRoots };
  }

  /** Build the complete public `ISiteManifest` from SQLite alone (zero R2 reads). */
  async buildManifest(projectId: string): Promise<ISiteManifest> {
    if (!AccessPassPolicy.text(projectId, 512)) throw new IdentityError('INVALID_REQUEST');
    const { results } = await this.db.prepare(MANIFEST_SNAPSHOT).bind(projectId).all<TManifestSnapshotRow>();
    const head = results.find((row) => row.source === 'head');
    const liveRows = results.filter((row) => row.source === 'entry');
    const gone = results.filter((row) => row.source === 'gone').map((row) => row.pattern);
    const { routes, prefabs, pageRoots, prefabRoots } = this.assembleLiveEntries(liveRows);
    const hasRoots = Object.keys(pageRoots).length > 0 || Object.keys(prefabRoots).length > 0;
    const roots = hasRoots ? parseRoots({ pages: pageRoots, prefabs: prefabRoots }) : EMPTY_ROOTS;

    return {
      version: 1,
      revision: head?.revision ?? 0,
      generation: head?.generation ?? '',
      config: head ? ContentManifestMappers.parseConfigJson(head.config_json) : {},
      icon: head?.icon_tag && head?.icon_type ? { tag: head.icon_tag, type: head.icon_type } : null,
      routes: sortManifestRoutes(routes),
      gone: [...new Set(gone.filter((p) => p.startsWith('/')))].sort(),
      prefabs,
      roots,
    };
  }

  async readHead(projectId: string): Promise<IContentHeadRecord | null> {
    if (!AccessPassPolicy.text(projectId, 512)) throw new IdentityError('INVALID_REQUEST');
    const row = await this.db.prepare('SELECT * FROM project_content_heads WHERE project_id = ?')
      .bind(projectId)
      .first<IHeadRow>();
    if (!row) return null;
    return {
      projectId: row.project_id,
      revision: row.revision,
      generation: row.generation,
      config: ContentManifestMappers.parseConfigJson(row.config_json),
      icon: row.icon_tag && row.icon_type ? { tag: row.icon_tag, type: row.icon_type } : null,
      syncedRevision: row.synced_revision,
      manifestEtag: row.manifest_etag,
      updatedAtMs: row.updated_at_ms,
    };
  }

  private async loadEntities(projectId: string, kind?: TContentKind): Promise<readonly IContentEntityRecord[]> {
    const kindSql = kind ? ' AND e.kind = ?' : '';
    const args = kind ? [projectId, kind] : [projectId];
    const [entityRows, versionRows, draftRows] = await Promise.all([
      this.db.prepare(
        'SELECT r.*, e.kind AS entity_kind, e.name AS entity_name, e.live_rev, e.next_rev, e.locked, '
        + 'e.type AS entity_type, e.endpoint AS entity_endpoint, e.names_json, e.deleted, e.palette_origin_json '
        + 'FROM project_content_entities e '
        + 'JOIN resource_ownership r ON r.project_id = e.project_id AND r.resource_id = e.resource_id '
        + `WHERE e.project_id = ?${kindSql} AND e.deleted = 0 AND r.state = 'live' `
        + 'ORDER BY e.kind, e.name',
      ).bind(...args).all<IEntityJoinedRow>(),
      this.db.prepare(
        'SELECT v.resource_id, v.rev, v.status, v.blob_key, v.blob_sha256, v.pattern, v.roots_entry_json, v.created_at_ms '
        + 'FROM project_content_versions v '
        + 'JOIN project_content_entities e ON e.project_id = v.project_id AND e.resource_id = v.resource_id '
        + `WHERE e.project_id = ?${kindSql} AND e.deleted = 0 `
        + 'ORDER BY v.resource_id, v.rev',
      ).bind(...args).all<IVersionRow>(),
      this.db.prepare(
        'SELECT d.resource_id, d.draft_id, d.seq, d.base_rev, d.blob_key, d.blob_sha256, d.created_at, d.title, d.pattern, d.updated_at_ms '
        + 'FROM project_content_drafts d '
        + 'JOIN project_content_entities e ON e.project_id = d.project_id AND e.resource_id = d.resource_id '
        + `WHERE e.project_id = ?${kindSql} AND e.deleted = 0 `
        + 'ORDER BY d.resource_id, d.updated_at_ms DESC, d.draft_id',
      ).bind(...args).all<IDraftRow>(),
    ]);

    const versionsByResource = new Map<string, IContentVersionRecord[]>();
    for (const row of versionRows.results) {
      const list = versionsByResource.get(row.resource_id) ?? [];
      list.push(ContentManifestMappers.versionOf(row));
      versionsByResource.set(row.resource_id, list);
    }
    const draftsByResource = new Map<string, IContentDraftRecord[]>();
    for (const row of draftRows.results) {
      const list = draftsByResource.get(row.resource_id) ?? [];
      list.push(ContentManifestMappers.draftOf(row));
      draftsByResource.set(row.resource_id, list);
    }

    return entityRows.results.map((row) => ContentManifestMappers.entityOf(
      row,
      versionsByResource.get(row.resource_id) ?? [],
      draftsByResource.get(row.resource_id) ?? [],
    ));
  }

  async listEntities(projectId: string, kind: TContentKind): Promise<readonly IContentEntityRecord[]> {
    if (!AccessPassPolicy.text(projectId, 512) || !ContentManifestValidator.isKind(kind)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    return this.loadEntities(projectId, kind);
  }

  async listAllEntities(projectId: string): Promise<readonly IContentEntityRecord[]> {
    if (!AccessPassPolicy.text(projectId, 512)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    return this.loadEntities(projectId);
  }

  async readEntity(projectId: string, kind: TContentKind, name: string): Promise<IContentEntityRecord | null> {
    if (!AccessPassPolicy.text(projectId, 512) || !ContentManifestValidator.isKind(kind)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    ContentManifestValidator.assertEntityName(name);
    const row = await this.db.prepare(
      'SELECT r.*, e.kind AS entity_kind, e.name AS entity_name, e.live_rev, e.next_rev, e.locked, '
      + 'e.type AS entity_type, e.endpoint AS entity_endpoint, e.names_json, e.deleted, e.palette_origin_json '
      + 'FROM project_content_entities e '
      + 'JOIN resource_ownership r ON r.project_id = e.project_id AND r.resource_id = e.resource_id '
      + 'WHERE e.project_id = ? AND e.kind = ? AND e.name = ? AND e.deleted = 0 AND r.state = \'live\'',
    ).bind(projectId, kind, name).first<IEntityJoinedRow>();
    return row ? this.hydrateEntity(row) : null;
  }

  async readEntityById(projectId: string, resourceId: string): Promise<IContentEntityRecord | null> {
    if (!AccessPassPolicy.text(projectId, 512) || !AccessPassPolicy.text(resourceId, 512)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const row = await this.db.prepare(
      'SELECT r.*, e.kind AS entity_kind, e.name AS entity_name, e.live_rev, e.next_rev, e.locked, '
      + 'e.type AS entity_type, e.endpoint AS entity_endpoint, e.names_json, e.deleted, e.palette_origin_json '
      + 'FROM project_content_entities e '
      + 'JOIN resource_ownership r ON r.project_id = e.project_id AND r.resource_id = e.resource_id '
      + 'WHERE e.project_id = ? AND e.resource_id = ?',
    ).bind(projectId, resourceId).first<IEntityJoinedRow>();
    return row ? this.hydrateEntity(row) : null;
  }

  private async hydrateEntity(row: IEntityJoinedRow): Promise<IContentEntityRecord> {
    const [versions, drafts] = await Promise.all([
      this.db.prepare(
        'SELECT resource_id, rev, status, blob_key, blob_sha256, pattern, roots_entry_json, created_at_ms '
        + 'FROM project_content_versions WHERE project_id = ? AND resource_id = ? ORDER BY rev',
      ).bind(row.project_id, row.resource_id).all<IVersionRow>(),
      this.db.prepare(
        'SELECT resource_id, draft_id, seq, base_rev, blob_key, blob_sha256, created_at, title, pattern, updated_at_ms '
        + 'FROM project_content_drafts WHERE project_id = ? AND resource_id = ? ORDER BY updated_at_ms DESC, draft_id',
      ).bind(row.project_id, row.resource_id).all<IDraftRow>(),
    ]);
    return ContentManifestMappers.entityOf(
      row,
      versions.results.map(ContentManifestMappers.versionOf),
      drafts.results.map(ContentManifestMappers.draftOf),
    );
  }

  async readDraft(
    ...args: [projectId: string, kind: TContentKind, name: string, draftId: string]
  ): Promise<IContentDraftRecord | null> {
    const [projectId, kind, name, draftId] = args;
    if (!AccessPassPolicy.text(projectId, 512) || !ContentManifestValidator.isKind(kind)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    ContentManifestValidator.assertEntityName(name);
    ContentManifestValidator.assertDraftId(draftId);
    const row = await this.db.prepare(
      'SELECT d.resource_id, d.draft_id, d.seq, d.base_rev, d.blob_key, d.blob_sha256, d.created_at, d.title, d.pattern, d.updated_at_ms '
      + 'FROM project_content_drafts d '
      + 'JOIN project_content_entities e ON e.project_id = d.project_id AND e.resource_id = d.resource_id '
      + 'JOIN resource_ownership r ON r.project_id = e.project_id AND r.resource_id = e.resource_id '
      + 'WHERE e.project_id = ? AND e.kind = ? AND e.name = ? AND e.deleted = 0 AND r.state = \'live\' AND d.draft_id = ?',
    ).bind(projectId, kind, name, draftId).first<IDraftRow>();
    return row ? ContentManifestMappers.draftOf(row) : null;
  }

  async readVersion(
    ...args: [projectId: string, kind: TContentKind, name: string, rev: number]
  ): Promise<IContentVersionRecord | null> {
    const [projectId, kind, name, rev] = args;
    if (!AccessPassPolicy.text(projectId, 512) || !ContentManifestValidator.isKind(kind)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    ContentManifestValidator.assertEntityName(name);
    ContentManifestValidator.assertPositiveInt(rev);
    const row = await this.db.prepare(
      'SELECT v.resource_id, v.rev, v.status, v.blob_key, v.blob_sha256, v.pattern, v.roots_entry_json, v.created_at_ms '
      + 'FROM project_content_versions v '
      + 'JOIN project_content_entities e ON e.project_id = v.project_id AND e.resource_id = v.resource_id '
      + 'JOIN resource_ownership r ON r.project_id = e.project_id AND r.resource_id = e.resource_id '
      + 'WHERE e.project_id = ? AND e.kind = ? AND e.name = ? AND e.deleted = 0 AND r.state = \'live\' AND v.rev = ?',
    ).bind(projectId, kind, name, rev).first<IVersionRow>();
    return row ? ContentManifestMappers.versionOf(row) : null;
  }

  async liveRoutes(projectId: string): Promise<readonly ISiteManifestRoute[]> {
    if (!AccessPassPolicy.text(projectId, 512)) throw new IdentityError('INVALID_REQUEST');
    const rows = await this.db.prepare(
      'SELECT e.name, e.live_rev, e.endpoint, v.blob_key, v.pattern, v.roots_entry_json '
      + 'FROM project_content_entities e '
      + 'JOIN project_content_versions v ON v.project_id = e.project_id AND v.resource_id = e.resource_id AND v.rev = e.live_rev '
      + 'WHERE e.project_id = ? AND e.kind = \'pages\' AND e.deleted = 0 AND e.live_rev IS NOT NULL AND v.pattern IS NOT NULL',
    ).bind(projectId).all<{
      name: string;
      live_rev: number;
      endpoint: 'handler' | 'action' | null;
      blob_key: string;
      pattern: string;
      roots_entry_json: string | null;
    }>();
    const routes: ISiteManifestRoute[] = [];
    for (const row of rows.results) {
      if (!row.pattern.startsWith('/')) continue;
      const rootsHint = ContentManifestMappers.parseRawJson(row.roots_entry_json);
      routes.push({
        pattern: row.pattern,
        name: row.name,
        rev: row.live_rev,
        blob: row.blob_key,
        ...(row.endpoint ? { endpoint: row.endpoint } : {}),
        ...(isPrivateRootsHint(rootsHint) ? { private: true } : {}),
      });
    }
    return sortManifestRoutes(routes);
  }
}
