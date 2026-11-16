-- A browser/program authorization is confirmed once by the interactive family that saw its proposal.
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
