-- A session is one absolute family: refresh rotation never extends expires_at.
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
