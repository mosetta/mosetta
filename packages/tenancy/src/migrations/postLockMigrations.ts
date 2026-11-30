import type { IMigration } from './types';
import { RETIRE_RESOURCE_LOCKS_SQL_PART_1 } from './retireResourceLocksPart1';
import { RETIRE_RESOURCE_LOCKS_SQL_PART_2 } from './retireResourceLocksPart2';

export const POST_LOCK_MIGRATIONS: readonly IMigration[] = [
  {
    name: '0044_retire_resource_locks',
    sql: RETIRE_RESOURCE_LOCKS_SQL_PART_1 + RETIRE_RESOURCE_LOCKS_SQL_PART_2,
  },
  {
    name: '0045_palette_ids_and_multi_palettes',
    sql: `-- Stable palette GUIDs and multiple palettes with distinct brands per project.
ALTER TABLE tile_palettes ADD COLUMN id TEXT;
UPDATE tile_palettes SET id = 'pal_' || brand WHERE id IS NULL;
CREATE UNIQUE INDEX tile_palettes_id ON tile_palettes(id);

ALTER TABLE project_io_palette_ensures ADD COLUMN palette_id TEXT;

DROP TRIGGER project_io_palette_ensure;
CREATE TRIGGER project_io_palette_ensure AFTER INSERT ON project_io_palette_ensures BEGIN
  INSERT INTO project_io_assert(required) SELECT NULL WHERE EXISTS(
    SELECT 1 FROM projects other WHERE other.id <> NEW.project_id AND COALESCE(other.namespace, other.subdomain) = NEW.brand
  );
  INSERT INTO tile_palettes(id, brand, project_id, created_at)
    VALUES(COALESCE(NEW.palette_id, 'pal_' || lower(hex(randomblob(12)))), NEW.brand, NEW.project_id, NEW.created_at_ms)
    ON CONFLICT(brand) DO NOTHING;
  INSERT INTO project_io_assert(required) SELECT NULL WHERE NOT EXISTS(
    SELECT 1 FROM tile_palettes WHERE brand = NEW.brand AND project_id = NEW.project_id
  );
  INSERT INTO palette_attachments(project_id, brand, attached_at) VALUES(NEW.project_id, NEW.brand, NEW.created_at_ms)
    ON CONFLICT(project_id, brand) DO NOTHING;
  UPDATE project_io_palette_ensures SET next_generation = (SELECT source_generation FROM project_resource_catalogues WHERE project_id = NEW.project_id)
    WHERE operation_id = NEW.operation_id;
  INSERT INTO project_io_assert(required) SELECT NULL WHERE NOT EXISTS(
    SELECT 1 FROM project_io_palette_ensures WHERE operation_id = NEW.operation_id
      AND next_generation IN (previous_generation, previous_generation + 1)
  );
END;
`,
  },
  {
    name: '0046_identity_session_dismissed',
    sql: `-- Allow hiding ended (revoked or expired) sessions and program keys from /account
-- without violating historical foreign keys such as project_invitations.issuer_session_id.
ALTER TABLE identity_sessions ADD COLUMN dismissed_at INTEGER;
`,
  },
  {
    name: '0047_project_external_tile_hosts',
    sql: `-- External public tile host URLs attached to a project (decentralized tile palettes over HTTPS).
CREATE TABLE project_external_tile_hosts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  label TEXT,
  allow_server_actions INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  UNIQUE(project_id, url)
);
CREATE INDEX project_external_tile_hosts_by_project ON project_external_tile_hosts(project_id);
`,
  },
  {
    name: '0048_project_domains',
    sql: `-- Verified custom domains attached to projects (CNAME/ALIAS + TXT ownership verification).
CREATE TABLE project_domains (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  domain TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  verification_token TEXT NOT NULL,
  verified_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX project_domains_by_project ON project_domains(project_id);
`,
  },
];
