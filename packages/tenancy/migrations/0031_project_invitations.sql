-- Invitation capabilities persist only as hashes. History retains its original family references.
CREATE TABLE project_invitations (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  secret_hash TEXT NOT NULL UNIQUE CHECK (length(secret_hash) = 64),
  issuer_id TEXT NOT NULL REFERENCES users (id),
  issuer_session_id TEXT NOT NULL REFERENCES identity_sessions (id),
  issuer_grant_id TEXT REFERENCES identity_grants (id),
  role_ids TEXT NOT NULL CHECK (json_valid(role_ids) AND json_type(role_ids) = 'array' AND json_array_length(role_ids) > 0),
  ceiling TEXT NOT NULL CHECK (json_valid(ceiling) AND json_type(ceiling) = 'array'),
  origin_json TEXT NOT NULL CHECK (json_valid(origin_json)),
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms > created_at_ms),
  state TEXT NOT NULL CHECK (state IN ('pending', 'accepted', 'revoked')),
  accepted_by TEXT REFERENCES users (id),
  changed_by TEXT REFERENCES users (id),
  changed_at_ms INTEGER,
  write_nonce TEXT,
  CHECK ((state = 'accepted') = (accepted_by IS NOT NULL)),
  CHECK ((state = 'pending') = (changed_at_ms IS NULL))
);
CREATE INDEX project_invitations_pending ON project_invitations (project_id, state, expires_at_ms);
CREATE TRIGGER project_invitation_immutable BEFORE UPDATE OF id, project_id, secret_hash, issuer_id, issuer_session_id,
  issuer_grant_id, role_ids, ceiling, origin_json, created_at_ms, expires_at_ms ON project_invitations BEGIN
  SELECT RAISE(ABORT, 'invitation intent is immutable');
END;
CREATE TRIGGER project_invitation_terminal BEFORE UPDATE OF state, accepted_by, changed_by, changed_at_ms ON project_invitations
WHEN OLD.state <> 'pending' BEGIN
  SELECT RAISE(ABORT, 'invitation is terminal');
END;
CREATE TRIGGER project_invitation_history BEFORE DELETE ON project_invitations BEGIN
  SELECT RAISE(ABORT, 'invitation history is retained');
END;
CREATE VIEW project_invitation_audit AS SELECT id AS invitation_id, project_id, issuer_id, issuer_session_id,
  issuer_grant_id, role_ids, json_extract(origin_json, '$.provenance.proof.via') AS through_json,
  json_extract(origin_json, '$.provenance.catalogue') AS issued_source_json,
  created_at_ms, expires_at_ms, state AS result, accepted_by, changed_by, changed_at_ms
FROM project_invitations;
