import type { IMigration } from './types';

export const IDENTITY_CORE_MIGRATIONS: readonly IMigration[] = [
  {
    name: '0018_oidc_attempts',
    sql: `-- One-use OIDC code-flow attempts, held only by the identity service.
-- The browser presents a random host-only cookie; only its SHA-256 digest is stored.
CREATE TABLE oidc_attempts (
  state TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL,
  nonce TEXT NOT NULL,
  pkce_verifier TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  return_to TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX oidc_attempts_by_expiry ON oidc_attempts (expires_at);
`,
  },
  {
    name: '0019_identity_sessions',
    sql: `-- A session is one absolute family: refresh rotation never extends expires_at.
CREATE TABLE identity_sessions (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('session', 'program')),
  grant_id TEXT,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  CHECK (expires_at > created_at),
  CHECK ((kind = 'session' AND grant_id IS NULL) OR (kind = 'program' AND grant_id IS NOT NULL))
);

CREATE INDEX identity_sessions_by_person ON identity_sessions (person_id, created_at);

-- Consumed hashes remain recognizable until the family ends, so reuse revokes descendants.
-- Bearer values are never stored. Each hash can have at most one replacement.
CREATE TABLE identity_refresh (
  hash TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES identity_sessions (id) ON DELETE CASCADE,
  used_at INTEGER,
  previous_hash TEXT UNIQUE
);

CREATE INDEX identity_refresh_by_session ON identity_refresh (session_id);
`,
  },
  {
    name: '0020_identity_grants',
    sql: `-- Immutable concrete consent ceilings. Only revoked_at changes after insertion.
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

CREATE INDEX identity_grants_by_session ON identity_grants (session_id);
CREATE INDEX identity_grants_by_person ON identity_grants (person_id, issued_at);
`,
  },
  {
    name: '0021_identity_codes',
    sql: `-- Opaque authorization codes are one-use across the whole installation.
-- A browser code is redeemed only through a trusted server binding; public clients get program codes.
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

CREATE INDEX identity_codes_by_expiry ON identity_codes (expires_at);
`,
  },
  {
    name: '0022_identity_clients',
    sql: `-- Public OAuth refreshes retain their exact client binding for the entire program family.
ALTER TABLE identity_sessions ADD COLUMN client_id TEXT CHECK (client_id IS NULL OR kind = 'program');

CREATE TABLE identity_oauth_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  grant_types TEXT NOT NULL
);
`,
  },
  {
    name: '0023_identity_authorization_requests',
    sql: `-- A browser/program authorization is confirmed once by the interactive family that saw its proposal.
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

CREATE INDEX identity_authorization_requests_by_expiry ON identity_authorization_requests (expires_at);
`,
  },
  {
    name: '0024_identity_bootstrap',
    sql: `-- Operator-confirmed stable provider identities are bound once, after verified OIDC sign-in.
-- Person IDs come from the real migrated registry. No display name or email participates.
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
`,
  },
];
