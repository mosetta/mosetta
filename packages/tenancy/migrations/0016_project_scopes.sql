-- Logical resource scopes have stable IDs within a project. Names are display fields.
CREATE TABLE project_scopes (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  title_key TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, id),
  UNIQUE (project_id, title_key)
);

INSERT INTO project_scopes (project_id, id, title, title_key, description, revision, created_at)
SELECT id, 'common', 'Common', 'common', '', 1, created_at FROM projects;
