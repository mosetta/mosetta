-- Existing projects without a row retain their original JS lifetime.
CREATE TABLE project_runtime_contexts (
  project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  policy TEXT NOT NULL CHECK (policy IN ('isolated', 'reusable')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision BETWEEN 1 AND 9007199254740991)
);
