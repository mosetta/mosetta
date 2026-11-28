export const RETIRE_RESOURCE_LOCKS_SQL_PART_1 = `-- Retire the 7 resource lock/execution tables and 2 legacy media staging tables.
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
`;
