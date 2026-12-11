CREATE TABLE IF NOT EXISTS project_upgrade_batches (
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
