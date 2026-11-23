-- Retire the 7 resource lock/execution tables and 2 legacy media staging tables.
-- All content, media, and project-memory writes now use lock-free single-statement SQLite CAS.
CREATE TABLE _m0044_resource_ownership AS
  SELECT project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state
  FROM resource_ownership;
CREATE TABLE _m0044_project_content_entities AS
  SELECT project_id, resource_id, kind, name, live_rev, next_rev, locked, type, endpoint, names_json, deleted
  FROM project_content_entities;
CREATE TABLE _m0044_project_content_versions AS
  SELECT project_id, resource_id, rev, status, blob_key, blob_sha256, pattern, roots_entry_json, created_at_ms
  FROM project_content_versions;
CREATE TABLE _m0044_project_content_drafts AS
  SELECT project_id, resource_id, draft_id, seq, base_rev, blob_key, blob_sha256, created_at, title, pattern, updated_at_ms
  FROM project_content_drafts;
CREATE TABLE _m0044_media_upload_tickets AS
  SELECT ticket_digest, project_id, resource_id, incarnation, scope_id, access_version, owner_person_id, owner_proof_digest,
    continuation_json, source_key, source_generation, command_digest, expected_sha256, size, content_type,
    staging_key, final_key, issue_operation_id, publish_operation_id, expires_at_ms
  FROM media_upload_tickets;
CREATE TABLE _m0044_media_saved_resources AS
  SELECT project_id, resource_id, incarnation, completion_operation_id, source_key, source_generation,
    saved_key, saved_version, sha256, size, content_type, md5, final_key
  FROM media_saved_resources;
CREATE TABLE _m0044_media_resource_publications AS
  SELECT project_id, resource_id, incarnation, operation_id, copy_digest, public_url, public_version, request_digest, state
  FROM media_resource_publications;

-- Clear mutual FK cycle (resource_ownership.active_operation_id -> resource_mutations) before bottom-up drops.
UPDATE resource_ownership SET active_operation_id = NULL WHERE active_operation_id IS NOT NULL;

DROP TRIGGER IF EXISTS project_retirement_commit;

DROP TABLE project_content_drafts;
DROP TABLE project_content_versions;
DROP TABLE project_content_entities;
DROP TABLE media_resource_publications;
DROP TABLE media_saved_resources;
DROP TABLE media_resource_completions;
DROP TABLE media_upload_publications;
DROP TABLE media_upload_tickets;
DROP TABLE resource_execution_steps;
DROP TABLE resource_content_plans;
DROP TABLE resource_execution;
DROP TABLE resource_projection_locks;
DROP TABLE resource_lookup_locks;
DROP TABLE resource_initializations;
DROP TABLE resource_mutations;
DROP TABLE resource_ownership;

CREATE TABLE resource_ownership (
  project_id TEXT NOT NULL REFERENCES projects (id),
  resource_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  lookup_key TEXT NOT NULL,
  incarnation TEXT NOT NULL,
  scope_id TEXT,
  access_version INTEGER NOT NULL CHECK (access_version > 0 AND access_version <= 9007199254740991),
  state TEXT NOT NULL CHECK (state IN ('live', 'tombstone')),
  PRIMARY KEY (project_id, resource_id),
  UNIQUE (project_id, incarnation),
  FOREIGN KEY (project_id, scope_id) REFERENCES project_scopes (project_id, id),
  CHECK ((state = 'live' AND scope_id IS NOT NULL) OR (state = 'tombstone' AND scope_id IS NULL))
);
CREATE UNIQUE INDEX resource_active_lookup ON resource_ownership (project_id, kind, lookup_key) WHERE state = 'live';

CREATE TABLE project_content_entities (
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('pages', 'prefabs')),
  name TEXT NOT NULL,
  live_rev INTEGER CHECK (live_rev IS NULL OR live_rev > 0),
  next_rev INTEGER NOT NULL DEFAULT 1 CHECK (next_rev > 0),
  locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
  type TEXT CHECK (type IS NULL OR type IN ('page', 'unit')),
  endpoint TEXT CHECK (endpoint IS NULL OR endpoint IN ('handler', 'action')),
  names_json TEXT CHECK (names_json IS NULL OR json_valid(names_json)),
  deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
  PRIMARY KEY (project_id, resource_id),
  FOREIGN KEY (project_id, resource_id) REFERENCES resource_ownership (project_id, resource_id)
);
CREATE INDEX project_content_entities_lookup ON project_content_entities (project_id, kind, name, deleted);
CREATE UNIQUE INDEX project_content_entities_active_name ON project_content_entities (project_id, kind, name) WHERE deleted = 0;

CREATE TABLE project_content_versions (
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  rev INTEGER NOT NULL CHECK (rev > 0),
  status TEXT NOT NULL CHECK (status IN ('published', 'archived')),
  blob_key TEXT NOT NULL,
  blob_sha256 TEXT NOT NULL,
  pattern TEXT,
  roots_entry_json TEXT CHECK (roots_entry_json IS NULL OR json_valid(roots_entry_json)),
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (project_id, resource_id, rev),
  FOREIGN KEY (project_id, resource_id) REFERENCES project_content_entities (project_id, resource_id)
);

CREATE TABLE project_content_drafts (
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  draft_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq > 0),
  base_rev INTEGER CHECK (base_rev IS NULL OR base_rev > 0),
  blob_key TEXT NOT NULL,
  blob_sha256 TEXT NOT NULL,
  created_at TEXT,
  title TEXT,
  pattern TEXT,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (project_id, resource_id, draft_id),
  FOREIGN KEY (project_id, resource_id) REFERENCES project_content_entities (project_id, resource_id)
);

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
  issue_operation_id TEXT NOT NULL UNIQUE,
  publish_operation_id TEXT NOT NULL UNIQUE,
  expires_at_ms INTEGER NOT NULL,
  FOREIGN KEY (project_id, resource_id) REFERENCES resource_ownership (project_id, resource_id),
  UNIQUE (project_id, final_key)
);

CREATE TABLE media_saved_resources (
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  incarnation TEXT NOT NULL,
  completion_operation_id TEXT NOT NULL UNIQUE,
  source_key TEXT NOT NULL,
  source_generation INTEGER NOT NULL,
  saved_key TEXT NOT NULL,
  saved_version TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  content_type TEXT NOT NULL,
  md5 TEXT,
  final_key TEXT NOT NULL,
  PRIMARY KEY (project_id, resource_id),
  FOREIGN KEY (project_id, resource_id) REFERENCES resource_ownership (project_id, resource_id)
);

CREATE TABLE media_resource_publications (
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  incarnation TEXT NOT NULL,
  operation_id TEXT NOT NULL UNIQUE,
  copy_digest TEXT NOT NULL,
  public_url TEXT NOT NULL,
  public_version TEXT,
  request_digest TEXT,
  state TEXT NOT NULL CHECK (state IN ('sealed', 'published')),
  PRIMARY KEY (project_id, resource_id),
  FOREIGN KEY (project_id, resource_id) REFERENCES media_saved_resources (project_id, resource_id)
);

INSERT INTO resource_ownership (project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state)
  SELECT project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state
  FROM _m0044_resource_ownership;
INSERT INTO project_content_entities (project_id, resource_id, kind, name, live_rev, next_rev, locked, type, endpoint, names_json, deleted)
  SELECT project_id, resource_id, kind, name, live_rev, next_rev, locked, type, endpoint, names_json, deleted
  FROM _m0044_project_content_entities;
INSERT INTO project_content_versions (project_id, resource_id, rev, status, blob_key, blob_sha256, pattern, roots_entry_json, created_at_ms)
  SELECT project_id, resource_id, rev, status, blob_key, blob_sha256, pattern, roots_entry_json, created_at_ms
  FROM _m0044_project_content_versions;
INSERT INTO project_content_drafts (project_id, resource_id, draft_id, seq, base_rev, blob_key, blob_sha256, created_at, title, pattern, updated_at_ms)
  SELECT project_id, resource_id, draft_id, seq, base_rev, blob_key, blob_sha256, created_at, title, pattern, updated_at_ms
  FROM _m0044_project_content_drafts;
INSERT INTO media_upload_tickets (ticket_digest, project_id, resource_id, incarnation, scope_id, access_version, owner_person_id, owner_proof_digest,
    continuation_json, source_key, source_generation, command_digest, expected_sha256, size, content_type,
    staging_key, final_key, issue_operation_id, publish_operation_id, expires_at_ms)
  SELECT ticket_digest, project_id, resource_id, incarnation, scope_id, access_version, owner_person_id, owner_proof_digest,
    continuation_json, source_key, source_generation, command_digest, expected_sha256, size, content_type,
    staging_key, final_key, issue_operation_id, publish_operation_id, expires_at_ms
  FROM _m0044_media_upload_tickets;
INSERT INTO media_saved_resources (project_id, resource_id, incarnation, completion_operation_id, source_key, source_generation,
    saved_key, saved_version, sha256, size, content_type, md5, final_key)
  SELECT project_id, resource_id, incarnation, completion_operation_id, source_key, source_generation,
    saved_key, saved_version, sha256, size, content_type, md5, final_key
  FROM _m0044_media_saved_resources;
INSERT INTO media_resource_publications (project_id, resource_id, incarnation, operation_id, copy_digest, public_url, public_version, request_digest, state)
  SELECT project_id, resource_id, incarnation, operation_id, copy_digest, public_url, public_version, request_digest, state
  FROM _m0044_media_resource_publications;

DROP TABLE _m0044_media_resource_publications;
DROP TABLE _m0044_media_saved_resources;
DROP TABLE _m0044_media_upload_tickets;
DROP TABLE _m0044_project_content_drafts;
DROP TABLE _m0044_project_content_versions;
DROP TABLE _m0044_project_content_entities;
DROP TABLE _m0044_resource_ownership;

CREATE TRIGGER resource_identity_immutable BEFORE UPDATE OF project_id, resource_id, kind, incarnation ON resource_ownership BEGIN
  SELECT RAISE(ABORT, 'resource identity is immutable');
END;

CREATE TRIGGER resource_ownership_transition BEFORE UPDATE OF lookup_key, scope_id, access_version, state ON resource_ownership
WHEN (NEW.lookup_key IS NOT OLD.lookup_key OR NEW.scope_id IS NOT OLD.scope_id
  OR NEW.access_version IS NOT OLD.access_version OR NEW.state IS NOT OLD.state)
  AND NOT (
    OLD.state = 'live'
    AND NEW.access_version = OLD.access_version + 1
    AND (
      (OLD.kind IN ('pages', 'prefabs') AND EXISTS (
        SELECT 1 FROM project_content_entities e
        WHERE e.project_id = OLD.project_id AND e.resource_id = OLD.resource_id AND e.kind = OLD.kind
          AND ((NEW.state = 'live' AND NEW.scope_id IS NOT NULL AND e.deleted = 0 AND NEW.lookup_key = e.kind || '/' || e.name)
            OR (NEW.state = 'tombstone' AND NEW.scope_id IS NULL AND NEW.lookup_key = OLD.lookup_key AND e.deleted = 1))
      ))
      OR (OLD.kind IN ('project-notes', 'project-resource', 'project-journal')
        AND NEW.lookup_key = OLD.lookup_key
        AND ((NEW.state = 'live' AND NEW.scope_id IS NOT NULL)
          OR (NEW.state = 'tombstone' AND NEW.scope_id IS NULL)))
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'invalid resource ownership transition');
END;

CREATE TRIGGER media_ticket_immutable BEFORE UPDATE ON media_upload_tickets BEGIN
  SELECT RAISE(ABORT, 'media ticket is immutable');
END;

CREATE TRIGGER media_ticket_known_storage BEFORE INSERT ON media_upload_tickets
WHEN NOT EXISTS (SELECT 1 FROM project_media_storage_bindings b WHERE b.project_id = NEW.project_id)
BEGIN
  SELECT RAISE(ABORT, 'Media requires a known physical binding');
END;

CREATE TRIGGER media_saved_immutable BEFORE UPDATE ON media_saved_resources BEGIN
  SELECT RAISE(ABORT, 'saved media is immutable');
END;

CREATE TRIGGER media_resource_publication_immutable BEFORE UPDATE OF project_id, resource_id, incarnation, operation_id, copy_digest, public_url ON media_resource_publications BEGIN
  SELECT RAISE(ABORT, 'media publication plan is immutable');
END;

CREATE TRIGGER media_resource_publication_result_once BEFORE UPDATE OF public_version, request_digest ON media_resource_publications
WHEN OLD.public_version IS NOT NULL OR NEW.public_version IS NULL OR NEW.request_digest IS NULL
BEGIN
  SELECT RAISE(ABORT, 'media publication result is immutable');
END;

CREATE TRIGGER media_resource_publication_state_once BEFORE UPDATE OF state ON media_resource_publications
WHEN OLD.state <> 'sealed' OR NEW.state <> 'published' OR NEW.public_version IS NULL OR NEW.request_digest IS NULL
BEGIN
  SELECT RAISE(ABORT, 'media publication transition is immutable');
END;

CREATE TRIGGER project_retirement_commit AFTER INSERT ON project_retirements BEGIN
 UPDATE projects SET status='deleting' WHERE id=NEW.project_id AND status='active' AND ready=1;
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'Retirement requires an active ready project') END;
 -- Same original authority after the status/source-generation transition, in this transaction.
 SELECT CASE WHEN NOT EXISTS (
WITH RECURSIVE
input(authority, intent, nonce, credential_key) AS (SELECT NEW.authority_json,json_object('projectId',NEW.project_id),NEW.nonce,NEW.credential_key),
clock(now_ms) AS (SELECT (CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))),
chain AS (
  SELECT g.*, 0 AS depth, json_array(g.id) AS visited FROM identity_grants g, input i
    WHERE g.id = json_extract(i.authority, '$.proof.grantId')
  UNION ALL
  SELECT p.*, c.depth + 1, json_insert(c.visited, '$[#]', p.id) FROM identity_grants p JOIN chain c ON p.id = c.parent_id
    WHERE c.depth < 8 AND NOT EXISTS (SELECT 1 FROM json_each(c.visited) WHERE value = p.id)
)
 SELECT 1 FROM input i,clock t JOIN projects p ON p.id=NEW.project_id
 JOIN project_resource_catalogues c ON c.project_id=p.id JOIN project_access_versions v ON v.project_id=p.id
 JOIN identity_sessions s ON s.id=json_extract(i.authority,'$.proof.sessionId')
 WHERE p.ready=1 AND p.mode='shared' AND p.subdomain=NEW.subdomain AND COALESCE(p.namespace,p.subdomain)=NEW.namespace
 AND p.storage_bucket IS json_extract(NEW.descriptor_json,'$.storage.bucket')
 AND p.storage_prefix=json_extract(NEW.descriptor_json,'$.storage.prefix')
 AND json_extract(i.authority,'$.sourcePolicy.slot')='platform'
 AND EXISTS(SELECT 1 FROM identities human WHERE human.user_id=NEW.person_id AND human.subject IS NOT NULL)
 AND (1=1  AND (json_type(i.authority, '$.sourcePolicy') IS NULL OR EXISTS (
 SELECT 1 FROM root_source_deployments d JOIN root_source_pins pin ON pin.deployment_id = d.deployment_id
 WHERE d.deployment_id = json_extract(i.authority, '$.sourcePolicy.deploymentId')
 AND d.revision = json_extract(i.authority, '$.sourcePolicy.revision') AND d.enabled = 1
 AND pin.slot = json_extract(i.authority, '$.sourcePolicy.slot')
 AND pin.pin_id = json_extract(i.authority, '$.sourcePolicy.pinId') AND pin.enabled = 1))
 AND NOT EXISTS(SELECT 1 FROM project_io_catalogues transition WHERE transition.state<>'completed' AND (transition.brand IS NULL OR EXISTS(SELECT 1 FROM project_io_catalogue_projects affected WHERE affected.operation_id=transition.operation_id AND affected.project_id=p.id) OR EXISTS(SELECT 1 FROM palette_attachments attachment WHERE attachment.project_id=p.id AND attachment.brand=transition.brand))) AND p.status = 'deleting'
 AND c.source_key = json_extract(i.authority, '$.catalogue.sourceKey')
 AND c.source_generation = json_extract(i.authority, '$.catalogue.sourceGeneration') + 1
 AND c.revision = json_extract(i.authority, '$.catalogue.revision')
 AND c.operations_hash IS NULL AND c.operations_json IS NULL

 AND v.revision = json_extract(i.authority, '$.accessRevision')
 AND json_extract(i.authority, '$.checkedAtMs') <= t.now_ms
 AND json_extract(i.authority, '$.sourceDeadlineMs') > t.now_ms
 AND (json_extract(i.authority, '$.cacheable') = 0 OR json_extract(i.authority, '$.decisionDeadlineMs') > t.now_ms)
 AND json_extract(i.authority, '$.proof.expiresAt') * 1000 > t.now_ms
 AND s.person_id = json_extract(i.authority, '$.proof.personId') AND s.revoked_at IS NULL
 AND s.created_at <= json_extract(i.authority, '$.proof.issuedAt') AND s.expires_at * 1000 > t.now_ms
 AND s.expires_at >= json_extract(i.authority, '$.proof.expiresAt')) AND (1=1  AND ((json_extract(i.authority, '$.proof.kind') = 'session' AND s.kind = 'session' AND s.grant_id IS NULL)
   OR (json_extract(i.authority, '$.proof.kind') IN ('program', 'delegated')
     AND (json_extract(i.authority, '$.proof.kind') <> 'program' OR (s.kind = 'program' AND s.grant_id = json_extract(i.authority, '$.proof.grantId')))
     AND EXISTS (SELECT 1 FROM chain g WHERE g.depth = 0 AND g.kind = json_extract(i.authority, '$.proof.kind')
       AND g.audience = json_extract(i.authority, '$.proof.audience') AND g.parent_token_id IS json_extract(i.authority, '$.proof.parentTokenId'))
     AND NOT EXISTS (SELECT 1 FROM chain g WHERE g.person_id <> s.person_id OR g.session_id <> s.id OR g.revoked_at IS NOT NULL
       OR g.expires_at * 1000 <= t.now_ms OR g.expires_at < json_extract(i.authority, '$.proof.expiresAt')
       OR g.issued_at > json_extract(i.authority, '$.proof.issuedAt') OR g.expires_at > s.expires_at)
     AND EXISTS (SELECT 1 FROM chain root WHERE root.parent_id IS NULL
       AND ((s.kind = 'program' AND root.kind = 'program' AND root.id = s.grant_id) OR (s.kind = 'session' AND root.kind = 'delegated')))))) AND (1=1
 AND NOT EXISTS(SELECT 1 FROM project_creations creation WHERE creation.state<>'completed' AND (creation.project_id IN (SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id) OR creation.template_project_id IN (SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id)))
 AND NOT EXISTS(SELECT 1 FROM projects candidate WHERE candidate.id IN (SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id) AND NOT(1=1  AND NOT EXISTS(SELECT 1 FROM project_io_operations io WHERE io.project_id=candidate.id AND io.state<>'completed') AND NOT EXISTS(SELECT 1 FROM project_io_catalogues transition WHERE transition.state<>'completed' AND (transition.brand IS NULL OR EXISTS(SELECT 1 FROM project_io_catalogue_projects affected WHERE affected.operation_id=transition.operation_id AND affected.project_id=candidate.id) OR EXISTS(SELECT 1 FROM palette_attachments attachment WHERE attachment.project_id=candidate.id AND attachment.brand=transition.brand))))))
 ) THEN RAISE(ABORT,'Retirement authority changed') END;
END;
