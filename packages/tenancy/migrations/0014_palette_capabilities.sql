CREATE TABLE project_palette_capabilities (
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
