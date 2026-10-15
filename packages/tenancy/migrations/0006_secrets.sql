-- A PROJECT'S SECRETS and plain settings, one table for both: what its server modules ask for by
-- name (a database token, a mail key, a sender address). A secret's value is sealed (AES-GCM under
-- the platform's root key, bound to the project, scope and name); a setting's is kept as is.
-- SCOPE is a path: `/` (the whole project), `/<namespace>` (a distribution), `/<namespace>/<module>`
-- (one server module, without its version) — a module gets the narrowest one that names it.
-- KEY_VERSION says which root key sealed a value: 0 until the key is ever rotated.
CREATE TABLE project_secrets (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  name TEXT NOT NULL,
  value TEXT NOT NULL,
  is_secret INTEGER NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  -- `<via>:<login>` of whoever set it last
  updated_by TEXT,
  PRIMARY KEY (project_id, scope, name)
);
