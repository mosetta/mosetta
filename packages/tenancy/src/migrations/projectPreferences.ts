export const PROJECT_PREFERENCE_MIGRATIONS = [
  { name: '0024_allowed_redirect_origins', sql: `-- Project-level allowlist of external HTTPS redirect origins (exact origins and https://*.domain wildcards).
ALTER TABLE projects ADD COLUMN allowed_redirect_origins TEXT;
` },
  { name: '0025_project_runtime_contexts', sql: `-- Existing projects without a row retain their original JS lifetime.
CREATE TABLE project_runtime_contexts (
  project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  policy TEXT NOT NULL CHECK (policy IN ('isolated', 'reusable')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision BETWEEN 1 AND 9007199254740991)
);
` },
] as const;
