-- The platform's tenancy: people, projects, memberships.
-- Portable SQL (the subset SQLite/D1 and Postgres share); text timestamps (ISO 8601), ids made by
-- the application. Logins are stored case folded (GitHub logins are case-insensitive).

CREATE TABLE users (
  via TEXT NOT NULL,
  login TEXT NOT NULL,
  -- how many projects the person may own: new people 0, the platform raises it
  project_limit INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (via, login)
);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  -- the project's address: <subdomain>.<platform domain>
  subdomain TEXT NOT NULL UNIQUE,
  -- provisioning | active | suspended | deleting
  status TEXT NOT NULL,
  -- shared (the platform's common worker) | dedicated (a worker of its own)
  mode TEXT NOT NULL,
  -- NULL: the platform's shared bucket
  storage_bucket TEXT,
  storage_prefix TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE members (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  via TEXT NOT NULL,
  login TEXT NOT NULL,
  -- owner | editor
  role TEXT NOT NULL,
  PRIMARY KEY (project_id, via, login)
);

CREATE INDEX members_by_user ON members (via, login);
