-- Public OAuth refreshes retain their exact client binding for the entire program family.
ALTER TABLE identity_sessions ADD COLUMN client_id TEXT CHECK (client_id IS NULL OR kind = 'program');

CREATE TABLE identity_oauth_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  grant_types TEXT NOT NULL
);
