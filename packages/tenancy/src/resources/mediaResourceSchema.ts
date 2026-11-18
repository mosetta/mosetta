/** Project-owned media lifecycle, after 0031. */
export const MEDIA_RESOURCE_MIGRATION = { name: '0032_media_resources', sql: `-- Uploader continuation protects completion only. Saved assets belong to the project.
CREATE TABLE media_resource_completions (
  ticket_digest TEXT PRIMARY KEY REFERENCES media_upload_tickets (ticket_digest),
  operation_id TEXT NOT NULL UNIQUE REFERENCES resource_mutations (operation_id),
  source_version TEXT NOT NULL,
  saved_key TEXT NOT NULL,
  source_md5 TEXT,
  copy_digest TEXT NOT NULL,
  saved_version TEXT,
  saved_request_digest TEXT
);
CREATE TRIGGER media_completion_plan_immutable BEFORE UPDATE OF ticket_digest,operation_id,source_version,saved_key,source_md5,copy_digest ON media_resource_completions BEGIN
 SELECT RAISE(ABORT,'media completion plan is immutable');
END;
CREATE TRIGGER media_completion_result_once BEFORE UPDATE OF saved_version,saved_request_digest ON media_resource_completions
WHEN OLD.saved_version IS NOT NULL OR NEW.saved_version IS NULL OR NEW.saved_request_digest IS NULL BEGIN
 SELECT RAISE(ABORT,'media completion result is immutable');
END;
CREATE TABLE media_saved_resources (
 project_id TEXT NOT NULL,
 resource_id TEXT NOT NULL,
 incarnation TEXT NOT NULL,
 completion_operation_id TEXT NOT NULL UNIQUE REFERENCES resource_mutations (operation_id),
 source_key TEXT NOT NULL,
 source_generation INTEGER NOT NULL,
 saved_key TEXT NOT NULL,
 saved_version TEXT NOT NULL,
 sha256 TEXT NOT NULL,
 size INTEGER NOT NULL,
 content_type TEXT NOT NULL,
 md5 TEXT,
 final_key TEXT NOT NULL,
 PRIMARY KEY(project_id,resource_id),
 FOREIGN KEY(project_id,resource_id) REFERENCES resource_ownership(project_id,resource_id)
);
CREATE TRIGGER media_saved_immutable BEFORE UPDATE ON media_saved_resources BEGIN
 SELECT RAISE(ABORT,'saved media is immutable');
END;
-- A completed save and its project-owned immutable asset become visible atomically.
-- A lost Worker reply must never leave a completed save dependent on the old uploader.
CREATE TRIGGER media_save_commit AFTER UPDATE OF state ON resource_mutations
WHEN NEW.state='completed' AND OLD.state<>'completed' AND EXISTS(SELECT 1 FROM media_resource_completions c WHERE c.operation_id=NEW.operation_id)
BEGIN
 INSERT INTO media_saved_resources(project_id,resource_id,incarnation,completion_operation_id,source_key,source_generation,saved_key,saved_version,sha256,size,content_type,md5,final_key)
 SELECT t.project_id,t.resource_id,t.incarnation,NEW.operation_id,t.source_key,t.source_generation,c.saved_key,c.saved_version,t.expected_sha256,t.size,t.content_type,c.source_md5,t.final_key
 FROM media_upload_tickets t JOIN media_resource_completions c ON c.ticket_digest=t.ticket_digest
 JOIN resource_execution e ON e.operation_id=c.operation_id JOIN resource_execution_steps s ON s.operation_id=e.operation_id
 JOIN resource_ownership r ON r.project_id=t.project_id AND r.resource_id=t.resource_id
 WHERE c.operation_id=NEW.operation_id AND NEW.operation='save' AND NEW.project_id=t.project_id AND NEW.resource_id=t.resource_id AND NEW.incarnation=t.incarnation
 AND e.state='finished' AND s.step_id='media-save-copy' AND s.state='completed' AND s.request_digest=c.saved_request_digest AND c.saved_version IS NOT NULL
 AND r.state='live' AND r.kind='media' AND r.incarnation=t.incarnation AND r.access_version=t.access_version AND r.scope_id=t.scope_id AND r.active_operation_id=NEW.operation_id;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM media_saved_resources a WHERE a.completion_operation_id=NEW.operation_id) THEN RAISE(ABORT,'completed media save requires immutable bytes') END;
END;
CREATE TABLE media_resource_publications (
 project_id TEXT NOT NULL,
 resource_id TEXT NOT NULL,
 incarnation TEXT NOT NULL,
 operation_id TEXT NOT NULL UNIQUE REFERENCES resource_mutations (operation_id),
 copy_digest TEXT NOT NULL,
 public_url TEXT NOT NULL,
 public_version TEXT,
 request_digest TEXT,
 state TEXT NOT NULL CHECK(state IN ('sealed','published')),
 PRIMARY KEY(project_id,resource_id),
 FOREIGN KEY(project_id,resource_id) REFERENCES media_saved_resources(project_id,resource_id)
);
CREATE TRIGGER media_resource_publication_immutable BEFORE UPDATE OF project_id,resource_id,incarnation,operation_id,copy_digest,public_url ON media_resource_publications BEGIN
 SELECT RAISE(ABORT,'media publication plan is immutable');
END;
CREATE TRIGGER media_resource_publication_result_once BEFORE UPDATE OF public_version,request_digest ON media_resource_publications
WHEN OLD.public_version IS NOT NULL OR NEW.public_version IS NULL OR NEW.request_digest IS NULL BEGIN
 SELECT RAISE(ABORT,'media publication result is immutable');
END;
CREATE TRIGGER media_resource_publication_state_once BEFORE UPDATE OF state ON media_resource_publications
WHEN OLD.state <> 'sealed' OR NEW.state <> 'published' OR NEW.public_version IS NULL OR NEW.request_digest IS NULL BEGIN
 SELECT RAISE(ABORT,'media publication transition is immutable');
END;
-- The legacy ticket's reserved operation ID now completes a save, with content.edit.
-- A new publication gets a new operation ID and no personal uploader ACL.
DROP TRIGGER media_old_chain_reserve;
DROP TRIGGER media_old_chain_step;

CREATE TRIGGER media_old_chain_reserve BEFORE INSERT ON resource_mutations
WHEN NEW.operation IN ('save','publish') AND EXISTS (SELECT 1 FROM media_upload_tickets t WHERE t.publish_operation_id=NEW.operation_id AND (t.expires_at_ms <= (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))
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
 WHERE json_extract(f.value,'$.projectId')=t.project_id AND json_extract(f.value,'$.permission')=CASE NEW.operation WHEN 'save' THEN 'content.edit' ELSE 'content.publish' END
 AND json_extract(f.value,'$.scopeId')=t.scope_id)))
BEGIN
 SELECT RAISE(ABORT, 'media issuance continuation is no longer valid');
END;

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
 WHERE json_extract(f.value,'$.projectId')=t.project_id AND json_extract(f.value,'$.permission')=CASE (SELECT operation FROM resource_mutations WHERE operation_id=NEW.operation_id) WHEN 'save' THEN 'content.edit' ELSE 'content.publish' END
 AND json_extract(f.value,'$.scopeId')=t.scope_id)))
BEGIN
 SELECT RAISE(ABORT, 'media issuance continuation is no longer valid');
END;
-- The cookie carries a short signed lease ID; the explicit reference set stays in Root SQL.
CREATE TABLE media_preview_leases (
 id TEXT PRIMARY KEY,
 project_id TEXT NOT NULL REFERENCES projects(id),
 operation_id TEXT NOT NULL REFERENCES resource_mutations(operation_id),
 preview_token TEXT NOT NULL,
 assets_json TEXT NOT NULL CHECK(json_valid(assets_json)),
 expires_at_ms INTEGER NOT NULL
);
CREATE TRIGGER media_preview_lease_immutable BEFORE UPDATE ON media_preview_leases BEGIN
 SELECT RAISE(ABORT,'media preview lease is immutable');
END;
` };
