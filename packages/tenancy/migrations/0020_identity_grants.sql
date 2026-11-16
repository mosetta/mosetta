-- Immutable concrete consent ceilings. Only revoked_at changes after insertion.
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
