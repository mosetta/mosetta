-- External public tile host URLs attached to a project (decentralized tile palettes over HTTPS).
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
