CREATE TABLE project_palette_extensions (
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
