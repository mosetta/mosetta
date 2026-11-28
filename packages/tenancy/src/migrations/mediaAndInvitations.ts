import type { IMigration } from './types';

export const MEDIA_AND_INVITATIONS_MIGRATIONS: readonly IMigration[] = [
  {
    name: '0029_media_uploads',
    sql: `-- Private Root ledger. A ticket is a nonce hash, never a human identity proof or store capability.
CREATE TABLE media_upload_tickets (
  ticket_digest TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  incarnation TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  access_version INTEGER NOT NULL CHECK (access_version > 0),
  owner_person_id TEXT NOT NULL,
  owner_proof_digest TEXT NOT NULL,
  continuation_json TEXT NOT NULL CHECK (json_valid(continuation_json)),
  source_key TEXT NOT NULL,
  source_generation INTEGER NOT NULL,
  command_digest TEXT NOT NULL,
  expected_sha256 TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size > 0 AND size <= 104857600),
  content_type TEXT NOT NULL,
  staging_key TEXT NOT NULL UNIQUE,
  final_key TEXT NOT NULL,
  issue_operation_id TEXT NOT NULL UNIQUE REFERENCES resource_mutations (operation_id),
  publish_operation_id TEXT NOT NULL UNIQUE,
  expires_at_ms INTEGER NOT NULL,
  FOREIGN KEY (project_id, resource_id) REFERENCES resource_ownership (project_id, resource_id),
  UNIQUE (project_id, final_key)
);
CREATE TRIGGER media_ticket_immutable BEFORE UPDATE ON media_upload_tickets BEGIN
  SELECT RAISE(ABORT, 'media ticket is immutable');
END;
CREATE TABLE media_upload_publications (
  ticket_digest TEXT PRIMARY KEY REFERENCES media_upload_tickets (ticket_digest),
  operation_id TEXT NOT NULL UNIQUE REFERENCES resource_mutations (operation_id),
  source_version TEXT NOT NULL,
  copy_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('sealed', 'published'))
);
CREATE TRIGGER media_publication_immutable BEFORE UPDATE OF ticket_digest, operation_id, source_version, copy_digest ON media_upload_publications BEGIN
  SELECT RAISE(ABORT, 'media copy plan is immutable');
END;
-- The generic planning abort must never free an initialization once a browser PUT could exist.
CREATE TRIGGER media_initialization_no_abort BEFORE UPDATE OF state ON resource_initializations
WHEN NEW.state = 'aborted' AND EXISTS (SELECT 1 FROM media_upload_tickets t WHERE t.issue_operation_id = NEW.operation_id)
BEGIN
  SELECT RAISE(ABORT, 'media ticket requires private quiescent recovery');
END;

-- The sealed issuance chain must still be live at the same primary CAS as the new leaf.
CREATE TRIGGER media_old_chain_reserve BEFORE INSERT ON resource_mutations
WHEN NEW.operation='publish' AND EXISTS (SELECT 1 FROM media_upload_tickets t WHERE t.publish_operation_id=NEW.operation_id AND (t.expires_at_ms <= (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))
 OR json_extract(t.continuation_json,'$.expiresAtMs') < t.expires_at_ms
 OR NOT EXISTS (SELECT 1 FROM identity_sessions s
 WHERE s.id=json_extract(t.continuation_json,'$.session.id') AND s.person_id=t.owner_person_id
 AND s.kind=json_extract(t.continuation_json,'$.session.kind') AND s.grant_id IS json_extract(t.continuation_json,'$.session.grantId')
 AND s.created_at=json_extract(t.continuation_json,'$.session.createdAt') AND s.expires_at=json_extract(t.continuation_json,'$.session.expiresAt')
 AND s.revoked_at IS NULL AND s.expires_at*1000>(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)))
 OR EXISTS (SELECT 1 FROM json_each(t.continuation_json,'$.grants') old WHERE NOT EXISTS (
 SELECT 1 FROM identity_grants g WHERE g.id=json_extract(old.value,'$.id') AND g.person_id=t.owner_person_id
 AND g.session_id=json_extract(t.continuation_json,'$.session.id') AND g.kind=json_extract(old.value,'$.kind')
 AND g.audience=json_extract(old.value,'$.audience') AND g.issued_at=json_extract(old.value,'$.issuedAt')
 AND g.expires_at=json_extract(old.value,'$.expiresAt') AND g.expires_at*1000>(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)) AND g.revoked_at IS NULL
 AND g.parent_id IS json_extract(old.value,'$.parentId') AND g.parent_token_id IS json_extract(old.value,'$.parentTokenId')
 AND json(g.ceiling)=json_extract(old.value,'$.ceiling')))
 OR NOT EXISTS (SELECT 1 FROM json_each(t.continuation_json,'$.floor') f
 WHERE json_extract(f.value,'$.projectId')=t.project_id AND json_extract(f.value,'$.permission')='content.publish'
 AND json_extract(f.value,'$.scopeId')=t.scope_id)))
BEGIN
 SELECT RAISE(ABORT, 'media issuance continuation is no longer valid');
END;

-- The sealed issuance chain must still be live at the same primary CAS as the new leaf.
CREATE TRIGGER media_old_chain_step BEFORE INSERT ON resource_execution_steps
WHEN EXISTS (SELECT 1 FROM media_upload_tickets t WHERE t.publish_operation_id=NEW.operation_id AND (t.expires_at_ms <= (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))
 OR json_extract(t.continuation_json,'$.expiresAtMs') < t.expires_at_ms
 OR NOT EXISTS (SELECT 1 FROM identity_sessions s
 WHERE s.id=json_extract(t.continuation_json,'$.session.id') AND s.person_id=t.owner_person_id
 AND s.kind=json_extract(t.continuation_json,'$.session.kind') AND s.grant_id IS json_extract(t.continuation_json,'$.session.grantId')
 AND s.created_at=json_extract(t.continuation_json,'$.session.createdAt') AND s.expires_at=json_extract(t.continuation_json,'$.session.expiresAt')
 AND s.revoked_at IS NULL AND s.expires_at*1000>(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)))
 OR EXISTS (SELECT 1 FROM json_each(t.continuation_json,'$.grants') old WHERE NOT EXISTS (
 SELECT 1 FROM identity_grants g WHERE g.id=json_extract(old.value,'$.id') AND g.person_id=t.owner_person_id
 AND g.session_id=json_extract(t.continuation_json,'$.session.id') AND g.kind=json_extract(old.value,'$.kind')
 AND g.audience=json_extract(old.value,'$.audience') AND g.issued_at=json_extract(old.value,'$.issuedAt')
 AND g.expires_at=json_extract(old.value,'$.expiresAt') AND g.expires_at*1000>(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)) AND g.revoked_at IS NULL
 AND g.parent_id IS json_extract(old.value,'$.parentId') AND g.parent_token_id IS json_extract(old.value,'$.parentTokenId')
 AND json(g.ceiling)=json_extract(old.value,'$.ceiling')))
 OR NOT EXISTS (SELECT 1 FROM json_each(t.continuation_json,'$.floor') f
 WHERE json_extract(f.value,'$.projectId')=t.project_id AND json_extract(f.value,'$.permission')='content.publish'
 AND json_extract(f.value,'$.scopeId')=t.scope_id)))
BEGIN
 SELECT RAISE(ABORT, 'media issuance continuation is no longer valid');
END;
`,
  },
  {
    name: '0030_identity_session_activity',
    sql: `-- Sampled full-verification metadata, separate from immutable family/grant/access proof fields.
CREATE TABLE identity_session_activity (
  session_id TEXT PRIMARY KEY REFERENCES identity_sessions (id) ON DELETE CASCADE,
  person_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  last_verified_at_ms INTEGER NOT NULL CHECK (last_verified_at_ms >= 0),
  last_verified_kind TEXT NOT NULL CHECK (last_verified_kind IN ('session', 'program', 'delegated'))
);
CREATE INDEX identity_activity_by_person ON identity_session_activity (person_id, last_verified_at_ms);
`,
  },
  {
    name: '0031_project_invitations',
    sql: `-- Invitation capabilities persist only as hashes. History retains its original family references.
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
`,
  },
];
