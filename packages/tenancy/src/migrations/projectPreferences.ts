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
  { name: '0026_handler_runtime_contexts', sql: `-- Per-handler JS lifetime overrides; missing rows inherit the project policy with revision 0.
CREATE TABLE project_handler_runtime_contexts (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('ssr', 'action')),
  target_id TEXT NOT NULL CHECK (length(target_id) BETWEEN 1 AND 512),
  policy TEXT NOT NULL CHECK (policy IN ('inherit', 'isolated', 'reusable')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision BETWEEN 0 AND 9007199254740991 AND (revision >= 1 OR policy = 'inherit')),
  PRIMARY KEY (project_id, target_kind, target_id)
);
` },
] as const;
