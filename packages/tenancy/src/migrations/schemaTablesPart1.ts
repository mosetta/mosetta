export const SCHEMA_TABLES_PART_1 = `-- Mosetta tenancy registry baseline schema (tables).

CREATE TABLE "users" (
  id TEXT PRIMARY KEY,
  -- how they are shown: the sign-in they last came by, and their login there
  via TEXT NOT NULL,
  login TEXT NOT NULL,
  -- how many projects the person may own; NULL — nobody set it: a newcomer's limit is theirs
  project_limit INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE "access_tokens" (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users (id),
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_used_at TEXT,
  scope TEXT
);

CREATE TABLE "github_installations" (
  user_id TEXT NOT NULL REFERENCES users (id),
  installation_id INTEGER NOT NULL,
  -- the account it is installed on (a login or an organization)
  account TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, installation_id)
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
, public_origin TEXT, namespace TEXT, disabled_distributions TEXT, icon TEXT, ready INTEGER NOT NULL DEFAULT 1 CHECK (ready IN (0,1)));

CREATE TABLE project_roles (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  allowances TEXT NOT NULL CHECK (json_valid(allowances)),
  includes TEXT NOT NULL CHECK (json_valid(includes)),
  PRIMARY KEY (project_id, id)
);

CREATE TABLE grants (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users (id),
  role_id TEXT NOT NULL,
  PRIMARY KEY (project_id, user_id, role_id),
  FOREIGN KEY (project_id, role_id) REFERENCES project_roles (project_id, id)
);

CREATE TABLE identities (
  user_id TEXT NOT NULL REFERENCES users (id),
  issuer TEXT NOT NULL,
  subject TEXT,
  -- how the provider calls them now — kept as the last sign-in said
  login TEXT NOT NULL,
  created_at TEXT NOT NULL,
  -- the last sign-in by it; NULL — none yet
  seen_at TEXT
);

CREATE TABLE identity_sessions (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('session', 'program')),
  grant_id TEXT,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER, client_id TEXT CHECK (client_id IS NULL OR kind = 'program'), dismissed_at INTEGER,
  CHECK (expires_at > created_at),
  CHECK ((kind = 'session' AND grant_id IS NULL) OR (kind = 'program' AND grant_id IS NOT NULL))
);

CREATE TABLE identity_authorization_requests (
  hash TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('browser', 'program')),
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  state TEXT NOT NULL,
  label TEXT NOT NULL,
  resource TEXT,
  browser_project_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  person_id TEXT REFERENCES users (id) ON DELETE CASCADE,
  session_id TEXT REFERENCES identity_sessions (id) ON DELETE CASCADE,
  templates TEXT,
  CHECK (expires_at > created_at),
  CHECK ((person_id IS NULL AND session_id IS NULL AND templates IS NULL)
      OR (person_id IS NOT NULL AND session_id IS NOT NULL AND templates IS NOT NULL))
);

CREATE TABLE identity_bootstrap (
  issuer TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_subject TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES users (id),
  created_at TEXT NOT NULL,
  bound_subject TEXT,
  bound_at TEXT,
  PRIMARY KEY (issuer, provider, provider_subject),
  UNIQUE (issuer, person_id),
  UNIQUE (issuer, bound_subject),
  CHECK ((bound_subject IS NULL AND bound_at IS NULL) OR (bound_subject IS NOT NULL AND bound_at IS NOT NULL))
);

CREATE TABLE identity_codes (
  hash TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('browser', 'program')),
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES identity_sessions (id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  ceiling TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  CHECK (expires_at > created_at),
  CHECK ((mode = 'browser' AND ceiling IS NULL) OR (mode = 'program' AND ceiling IS NOT NULL))
);

CREATE TABLE identity_device_attempts (
  key_hash TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL,
  hits INTEGER NOT NULL
);

CREATE TABLE identity_oauth_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  grant_types TEXT NOT NULL
);

CREATE TABLE identity_devices (
  hash TEXT PRIMARY KEY,
  user_hash TEXT NOT NULL UNIQUE,
  state_hash TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL REFERENCES identity_oauth_clients(id),
  challenge TEXT NOT NULL,
  authorization_nonce TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  interval_seconds INTEGER NOT NULL,
  next_poll_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','approved','denied')),
  code TEXT,
  consumed_at INTEGER,
  poll_result TEXT NOT NULL DEFAULT 'pending' CHECK(poll_result IN ('pending','approved','denied','slow_down'))
);

CREATE TABLE identity_grants (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES identity_sessions (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('program', 'delegated')),
  audience TEXT NOT NULL,
  ceiling TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  parent_id TEXT REFERENCES identity_grants (id),
  parent_token_id TEXT,
  CHECK (expires_at > issued_at),
  CHECK ((kind = 'program' AND parent_id IS NULL AND parent_token_id IS NULL)
      OR (kind = 'delegated' AND parent_token_id IS NOT NULL))
);

CREATE TABLE identity_refresh (
  hash TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES identity_sessions (id) ON DELETE CASCADE,
  used_at INTEGER,
  previous_hash TEXT UNIQUE
);

CREATE TABLE identity_session_activity (
  session_id TEXT PRIMARY KEY REFERENCES identity_sessions (id) ON DELETE CASCADE,
  person_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  last_verified_at_ms INTEGER NOT NULL CHECK (last_verified_at_ms >= 0),
  last_verified_kind TEXT NOT NULL CHECK (last_verified_kind IN ('session', 'program', 'delegated'))
);

CREATE TABLE "media_preview_leases" (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  operation_id TEXT,
  preview_token TEXT NOT NULL,
  assets_json TEXT NOT NULL CHECK (json_valid(assets_json)),
  expires_at_ms INTEGER NOT NULL
);
`;
