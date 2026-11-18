-- Sampled full-verification metadata, separate from immutable family/grant/access proof fields.
CREATE TABLE identity_session_activity (
  session_id TEXT PRIMARY KEY REFERENCES identity_sessions (id) ON DELETE CASCADE,
  person_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  last_verified_at_ms INTEGER NOT NULL CHECK (last_verified_at_ms >= 0),
  last_verified_kind TEXT NOT NULL CHECK (last_verified_kind IN ('session', 'program', 'delegated'))
);
CREATE INDEX identity_activity_by_person ON identity_session_activity (person_id, last_verified_at_ms);
