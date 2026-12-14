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
  { name: '0012_project_telemetry_alerts', sql: `CREATE TABLE project_telemetry_alerts (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  severity TEXT NOT NULL CHECK (severity IN ('warn', 'critical')),
  query TEXT NOT NULL,
  metric TEXT NOT NULL,
  operator TEXT NOT NULL CHECK (operator IN ('>', '>=', '<', '<=', 'delta_pct_lt', 'delta_pct_gt')),
  threshold REAL NOT NULL,
  window TEXT NOT NULL,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('site', 'route', 'tile', 'palette')),
  target_ref TEXT NOT NULL,
  muted_until_ms INTEGER,
  revision INTEGER NOT NULL,
  PRIMARY KEY (project_id, id)
);
` },
  { name: '0013_project_telemetry_dashboards', sql: `CREATE TABLE project_telemetry_dashboards (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  widgets_json TEXT NOT NULL CHECK (json_valid(widgets_json) AND json_type(widgets_json) = 'array'),
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (project_id, id),
  UNIQUE (project_id, slug)
);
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
];
