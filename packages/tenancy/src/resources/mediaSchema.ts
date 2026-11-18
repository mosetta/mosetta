/** Private Root schema; register after 0028_content_plans. */
export const MEDIA_UPLOAD_MIGRATION = { name: '0029_media_uploads', sql: `-- Private Root ledger. A ticket is a nonce hash, never a human identity proof or store capability.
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
` } as const;
