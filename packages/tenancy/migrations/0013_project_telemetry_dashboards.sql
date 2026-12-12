CREATE TABLE project_telemetry_dashboards (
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
