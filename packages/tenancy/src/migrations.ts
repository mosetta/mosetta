// Architectural invariants for Registry SQL migrations:
// - Physical plane separation: defines ONLY the Control Plane Registry schema (never per-site `app-*` tables).
// - Dialect portability: every statement must execute cleanly on SQLite/libSQL (`sqld`), D1, and `node:sqlite`.
// - Trigger-safe splitting: `CREATE TRIGGER ... BEGIN ... END` blocks contain internal semicolons and
//   MUST be parsed by a trigger-safe SQL splitter (never naive `sql.split(';')`).
// - No lock tables (retired): concurrency relies strictly on SQL CAS (`incarnation`/`access_version`/`seq`).
// The registry's baseline schema as a module — the same SQL as ../migrations/0001_init.sql,
// applied by hosts that run migrations themselves (a project's SQLite object, tests) instead of wrangler.
// Kept in sync with ../migrations by packages/tenancy/test/migrations.test.ts.
import { SCHEMA_TABLES_PART_1 } from './migrations/schemaTablesPart1';
import { SCHEMA_TABLES_PART_2 } from './migrations/schemaTablesPart2';
import { SCHEMA_TABLES_PART_3 } from './migrations/schemaTablesPart3';
import { SCHEMA_TABLES_PART_4 } from './migrations/schemaTablesPart4';
import { SCHEMA_INDEXES_AND_VIEWS } from './migrations/schemaIndexesAndViews';
import { SCHEMA_TRIGGERS_PART_1 } from './migrations/schemaTriggersPart1';
import { SCHEMA_TRIGGERS_PART_2 } from './migrations/schemaTriggersPart2';
import { MEDIA_LIFECYCLE_SQL } from './migrations/mediaLifecycle';
import { IDENTITY_LIFECYCLE_SQL } from './migrations/identityLifecycle';
import { CATALOGUE_RECOVERY_SQL } from './migrations/catalogueRecovery';
import { PROJECT_RETIREMENT_GUARD_SQL } from './migrations/projectRetirementGuard';
import { SERVICE_TECHNICAL_RECONCILE_SQL } from './migrations/serviceTechnicalReconcile';
import { PROJECT_MCP_OVERRIDES_SQL } from './migrations/projectMcpOverrides';
import type { IMigration } from './migrations/types';

export type { IMigration };

const BASELINE_SQL = [
  SCHEMA_TABLES_PART_1,
  SCHEMA_TABLES_PART_2,
  SCHEMA_TABLES_PART_3,
  SCHEMA_TABLES_PART_4,
  SCHEMA_INDEXES_AND_VIEWS,
  SCHEMA_TRIGGERS_PART_1,
  SCHEMA_TRIGGERS_PART_2,
].join('\n');

export const REGISTRY_MIGRATIONS: readonly IMigration[] = [
  { name: '0001_init', sql: BASELINE_SQL },
  { name: '0002_media_lifecycle', sql: MEDIA_LIFECYCLE_SQL },
  { name: '0004_identity_lifecycle', sql: IDENTITY_LIFECYCLE_SQL },
  { name: '0005_catalogue_recovery', sql: CATALOGUE_RECOVERY_SQL },
  { name: '0006_site_import_objects', sql: `CREATE TABLE site_archive_object_digests (
  bucket TEXT NOT NULL,
  object_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  PRIMARY KEY (bucket, object_key)
);
` },
  { name: '0007_project_retirement_guard', sql: PROJECT_RETIREMENT_GUARD_SQL },
  { name: '0008_palette_attachment_receipt', sql: `CREATE INDEX project_io_palette_first_attachment
ON project_io_palette_ensures (project_id, brand, source_key, previous_generation)
WHERE next_generation = previous_generation + 1;
` },
  { name: '0009_service_technical_reconcile', sql: SERVICE_TECHNICAL_RECONCILE_SQL },
  { name: '0010_upgrade_batches', sql: `CREATE TABLE IF NOT EXISTS project_upgrade_batches (
  project_id        TEXT NOT NULL,
  batch_id          TEXT NOT NULL,
  palette           TEXT NOT NULL,
  to_version        TEXT NOT NULL,
  mode              TEXT NOT NULL CHECK (mode IN ('draft', 'publish')),
  created_by        TEXT,
  created_at_ms     INTEGER NOT NULL,
  rolled_back_at_ms INTEGER,
  summary_json      TEXT NOT NULL,
  entries_json      TEXT NOT NULL,
  PRIMARY KEY (project_id, batch_id)
);

CREATE INDEX IF NOT EXISTS idx_upgrade_batches_project_created
  ON project_upgrade_batches (project_id, created_at_ms DESC);
` },
  { name: '0011_media_sha256_index', sql: `CREATE INDEX IF NOT EXISTS idx_media_saved_project_sha256
  ON media_saved_resources (project_id, sha256);
` },
  { name: '0014_palette_capabilities', sql: `CREATE TABLE project_palette_capabilities (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  palette TEXT NOT NULL,
  version TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  required_json TEXT NOT NULL CHECK (json_valid(required_json) AND json_type(required_json) = 'array'),
  granted_json TEXT NOT NULL CHECK (json_valid(granted_json) AND json_type(granted_json) = 'array'),
  PRIMARY KEY (project_id, source, palette)
);

-- Registries older than the squashed baseline can reach this migration before schema reconciliation.
CREATE TABLE IF NOT EXISTS project_external_tile_hosts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  label TEXT,
  allow_server_actions INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  UNIQUE(project_id, url)
);

CREATE TABLE project_external_tile_hosts_next (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  label TEXT,
  allow_server_actions INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  pin_json TEXT CHECK (pin_json IS NULL OR (json_valid(pin_json) AND json_type(pin_json) = 'object'))
);

INSERT INTO project_external_tile_hosts_next (id, project_id, url, label, enabled, created_at)
SELECT id, project_id, url, label, enabled, created_at FROM project_external_tile_hosts;
DROP TABLE project_external_tile_hosts;
ALTER TABLE project_external_tile_hosts_next RENAME TO project_external_tile_hosts;

CREATE INDEX project_external_tile_hosts_by_project ON project_external_tile_hosts(project_id);
CREATE UNIQUE INDEX project_external_tile_hosts_legacy_url ON project_external_tile_hosts(project_id, url) WHERE pin_json IS NULL;
CREATE UNIQUE INDEX project_external_tile_hosts_pin_palette ON project_external_tile_hosts(project_id, json_extract(pin_json, '$.palette')) WHERE pin_json IS NOT NULL;
` },
  { name: '0015_managed_palette_content', sql: `ALTER TABLE project_content_entities ADD COLUMN palette_origin_json TEXT CHECK (
  palette_origin_json IS NULL OR (json_valid(palette_origin_json) AND json_type(palette_origin_json) = 'object')
);

CREATE UNIQUE INDEX project_content_palette_origin
ON project_content_entities (
  project_id, kind, json_extract(palette_origin_json, '$.palette'), json_extract(palette_origin_json, '$.entry')
) WHERE palette_origin_json IS NOT NULL AND deleted = 0 AND locked = 1;
` },
  { name: '0016_palette_extensions', sql: `CREATE TABLE project_palette_extensions (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  palette TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('slot', 'point')),
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, source, palette, kind, name)
);

CREATE INDEX project_palette_extensions_by_project
ON project_palette_extensions (project_id, enabled);
` },
  { name: '0017_platform_project', sql: `DROP TRIGGER IF EXISTS project_subdomain_immutable;
UPDATE projects SET subdomain = 'platform', namespace = 'platform' WHERE subdomain = 'cabinet';
CREATE TRIGGER project_subdomain_immutable BEFORE UPDATE OF subdomain ON projects
WHEN NEW.subdomain IS NOT OLD.subdomain
BEGIN SELECT RAISE(ABORT,'Project subdomain is immutable'); END;

CREATE TABLE platform_attachment_move AS
SELECT a.* FROM palette_attachments a JOIN tile_palettes t ON t.brand = a.brand
JOIN projects p ON t.project_id = p.id WHERE p.subdomain = 'platform' AND t.brand = '@mosetta/cabinet';
DELETE FROM palette_attachments WHERE brand = '@mosetta/cabinet' AND project_id IN (SELECT project_id FROM platform_attachment_move);
UPDATE tile_palettes SET brand = '@mosetta/platform' WHERE brand = '@mosetta/cabinet' AND project_id IN (SELECT id FROM projects WHERE subdomain = 'platform');
INSERT INTO palette_attachments(project_id,brand,attached_at,served_by)
SELECT project_id,'@mosetta/platform',attached_at,served_by FROM platform_attachment_move;
DROP TABLE platform_attachment_move;

UPDATE project_roles SET allowances = replace(allowances, '"@mosetta/cabinet.operate"', '"@mosetta/platform.operate"')
WHERE project_id IN (SELECT id FROM projects WHERE subdomain = 'platform') AND instr(allowances, '"@mosetta/cabinet.operate"');
UPDATE identity_grants SET ceiling = (
  SELECT json_group_array(json(CASE WHEN json_extract(item.value, '$.permission') = '@mosetta/cabinet.operate'
    AND json_extract(item.value, '$.projectId') = (SELECT id FROM projects WHERE subdomain = 'platform')
    THEN json_set(item.value, '$.permission', '@mosetta/platform.operate') ELSE item.value END))
  FROM json_each(ceiling) item
)
WHERE revoked_at IS NULL AND json_valid(ceiling) AND instr(ceiling, '"@mosetta/cabinet.operate"');

UPDATE project_content_entities AS e
SET palette_origin_json = json_object('palette', '@mosetta/editor', 'version',
  CASE WHEN json_extract(v.roots_entry_json,'$.root') GLOB '@mosetta/editor@*/page*'
    THEN substr(json_extract(v.roots_entry_json,'$.root'),17,instr(substr(json_extract(v.roots_entry_json,'$.root'),17),'/')-1)
    ELSE '0.0.0' END, 'entry', e.name)
FROM project_content_versions AS v
WHERE e.kind = 'pages' AND e.locked = 1 AND e.deleted = 0 AND e.palette_origin_json IS NULL
AND e.project_id = v.project_id AND e.resource_id = v.resource_id AND e.live_rev = v.rev
AND (json_extract(v.roots_entry_json,'$.root') GLOB '@mosetta/editor@*/page*'
  OR json_extract(v.roots_entry_json,'$.root') GLOB '@mosetta/cabinet@*/main*')
AND ((e.name = 'workbench' AND v.pattern = '/workbench/{...rest}')
  OR (e.name = 'workbenchEditor' AND v.pattern = '/workbench/{kind}/{name}')
  OR (e.name = 'workbenchList' AND v.pattern = '/workbench/{kind}'));
` },
  { name: '0018_media_library', sql: `-- Keep immutable storage receipts separate from author-editable project metadata.
CREATE TABLE media_library (
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  original_name TEXT,
  created_at INTEGER,
  title TEXT,
  description TEXT NOT NULL DEFAULT '',
  deleted_at INTEGER,
  PRIMARY KEY (project_id, resource_id),
  FOREIGN KEY (project_id, resource_id) REFERENCES resource_ownership(project_id, resource_id) ON DELETE CASCADE
);

CREATE INDEX media_library_gc ON media_library(project_id, deleted_at) WHERE deleted_at IS NOT NULL;

-- Blob keys are immutable. Resolve active references by joining the current manifest at query time.
CREATE TABLE media_blob_refs (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  blob_key TEXT NOT NULL,
  refs_json TEXT NOT NULL CHECK (json_valid(refs_json) AND json_type(refs_json) = 'array'),
  PRIMARY KEY (project_id, blob_key)
);

DROP TRIGGER resource_ownership_transition;
CREATE TRIGGER resource_ownership_transition BEFORE UPDATE OF lookup_key, scope_id, access_version, state ON resource_ownership
WHEN (NEW.lookup_key IS NOT OLD.lookup_key OR NEW.scope_id IS NOT OLD.scope_id
  OR NEW.access_version IS NOT OLD.access_version OR NEW.state IS NOT OLD.state)
  AND NOT (
    OLD.state = 'live'
    AND NEW.access_version = OLD.access_version + 1
    AND (
      (OLD.kind IN ('pages', 'prefabs') AND EXISTS (
        SELECT 1 FROM project_content_entities e
        WHERE e.project_id = OLD.project_id AND e.resource_id = OLD.resource_id AND e.kind = OLD.kind
          AND ((NEW.state = 'live' AND NEW.scope_id IS NOT NULL AND e.deleted = 0 AND NEW.lookup_key = e.kind || '/' || e.name)
            OR (NEW.state = 'tombstone' AND NEW.scope_id IS NULL AND NEW.lookup_key = OLD.lookup_key AND e.deleted = 1))
      ))
      OR (OLD.kind = 'media' AND NEW.state = 'tombstone' AND NEW.scope_id IS NULL AND NEW.lookup_key = OLD.lookup_key
        AND EXISTS (SELECT 1 FROM media_library m WHERE m.project_id=OLD.project_id AND m.resource_id=OLD.resource_id AND m.deleted_at IS NOT NULL))
      OR (OLD.kind IN ('project-notes', 'project-resource', 'project-journal')
        AND NEW.lookup_key = OLD.lookup_key
        AND ((NEW.state = 'live' AND NEW.scope_id IS NOT NULL)
          OR (NEW.state = 'tombstone' AND NEW.scope_id IS NULL)))
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'invalid resource ownership transition');
END;

-- Fence the inverse race: a stale draft save or publish cannot reintroduce a deleted reference.
CREATE TRIGGER media_refs_draft_insert BEFORE INSERT ON project_content_drafts
WHEN EXISTS (
  SELECT 1 FROM media_blob_refs b, json_each(b.refs_json) j
  JOIN media_library m ON m.project_id=b.project_id AND m.resource_id=json_extract(j.value,'$.resourceId')
  WHERE b.project_id=NEW.project_id AND b.blob_key=NEW.blob_key AND m.deleted_at IS NOT NULL
)
BEGIN
  SELECT RAISE(ABORT, 'media reference deleted');
END;

CREATE TRIGGER media_refs_draft_update BEFORE UPDATE OF blob_key ON project_content_drafts
WHEN EXISTS (
  SELECT 1 FROM media_blob_refs b, json_each(b.refs_json) j
  JOIN media_library m ON m.project_id=b.project_id AND m.resource_id=json_extract(j.value,'$.resourceId')
  WHERE b.project_id=NEW.project_id AND b.blob_key=NEW.blob_key AND m.deleted_at IS NOT NULL
)
BEGIN
  SELECT RAISE(ABORT, 'media reference deleted');
END;

CREATE TRIGGER media_refs_version_insert BEFORE INSERT ON project_content_versions
WHEN NEW.status='published' AND EXISTS (
  SELECT 1 FROM media_blob_refs b, json_each(b.refs_json) j
  JOIN media_library m ON m.project_id=b.project_id AND m.resource_id=json_extract(j.value,'$.resourceId')
  WHERE b.project_id=NEW.project_id AND b.blob_key=NEW.blob_key AND m.deleted_at IS NOT NULL
)
BEGIN
  SELECT RAISE(ABORT, 'media reference deleted');
END;
` },
  { name: '0019_media_v2', sql: `-- Media 2.0 metadata (natural dimensions for 0 CLS, video duration, WebP thumb key, search text)
-- and ref-index version bump to include publicUrl / Markdown references.
ALTER TABLE media_library ADD COLUMN width INTEGER CHECK (width IS NULL OR width > 0);
ALTER TABLE media_library ADD COLUMN height INTEGER CHECK (height IS NULL OR height > 0);
ALTER TABLE media_library ADD COLUMN aspect_ratio REAL CHECK (aspect_ratio IS NULL OR aspect_ratio > 0);
ALTER TABLE media_library ADD COLUMN duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0);
ALTER TABLE media_library ADD COLUMN thumb_key TEXT;
ALTER TABLE media_library ADD COLUMN search_text TEXT NOT NULL DEFAULT '';

ALTER TABLE media_blob_refs ADD COLUMN index_version INTEGER NOT NULL DEFAULT 1;

CREATE INDEX media_library_created_idx
  ON media_library(project_id, created_at DESC, resource_id DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX media_publications_url_idx
  ON media_resource_publications(project_id, public_url);

CREATE INDEX media_saved_final_key_idx
  ON media_saved_resources(project_id, final_key);
` },
  { name: '0020_retired_palette_versions', sql: `-- Emergency-retired legacy palette versions (\`pkg@ver\` JSON array) blocked from direct ServerAction calls.
ALTER TABLE projects ADD COLUMN retired_palette_versions TEXT;
` },
  { name: '0021_project_purge', sql: `DROP TRIGGER project_retired_no_restore;
CREATE TRIGGER project_retired_no_restore BEFORE UPDATE OF status ON projects
WHEN EXISTS(SELECT 1 FROM project_retirements WHERE project_id=OLD.id)
 AND NOT ((OLD.status='active' AND NEW.status='deleting')
       OR (OLD.status='deleting' AND NEW.status='deleted'))
BEGIN SELECT RAISE(ABORT,'Retired project cannot be restored'); END;
` },
  { name: '0022_pending_catalogues', sql: `-- The authorization guard checks only unfinished releases, once per candidate in a batch.
CREATE INDEX project_io_catalogue_pending ON project_io_catalogues (brand, operation_id)
  WHERE state <> 'completed';
` },
  { name: '0023_project_mcp_overrides', sql: PROJECT_MCP_OVERRIDES_SQL },
  { name: '0024_allowed_redirect_origins', sql: `-- Project-level allowlist of external HTTPS redirect origins (exact origins and https://*.domain wildcards).
ALTER TABLE projects ADD COLUMN allowed_redirect_origins TEXT;
` },
];
