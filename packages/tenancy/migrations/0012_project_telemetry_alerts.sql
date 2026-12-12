CREATE TABLE project_telemetry_alerts (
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
