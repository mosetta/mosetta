export const SCHEMA_TABLES_PART_2 = `CREATE TABLE project_scopes (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  title_key TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, id),
  UNIQUE (project_id, title_key)
);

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

CREATE TABLE oidc_attempts (
  state TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL,
  nonce TEXT NOT NULL,
  pkce_verifier TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  return_to TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE tile_palettes (
  brand TEXT PRIMARY KEY,
  -- the project whose members publish into it
  project_id TEXT NOT NULL REFERENCES projects (id),
  created_at TEXT NOT NULL
, id TEXT);

CREATE TABLE palette_attachments (
  project_id TEXT NOT NULL REFERENCES projects (id),
  brand TEXT NOT NULL REFERENCES tile_palettes (brand),
  attached_at TEXT NOT NULL, served_by TEXT,
  PRIMARY KEY (project_id, brand)
);

CREATE TABLE personal_memory_conversations (
  project_id TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES users(id),
  conversation_id TEXT NOT NULL,
  title TEXT NOT NULL,
  state_json TEXT NOT NULL CHECK(json_valid(state_json)),
  updated_at TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  PRIMARY KEY(project_id, person_id, conversation_id)
);

CREATE TABLE personal_memory_imports (
  manifest_id TEXT NOT NULL,
  source_key TEXT NOT NULL,
  source_sha256 TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES users(id),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  PRIMARY KEY(manifest_id, source_key)
);

CREATE TABLE personal_memory_operations (
  operation_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES users(id),
  command TEXT NOT NULL CHECK(command IN ('keep', 'remove', 'take')),
  request_digest TEXT NOT NULL,
  request_json TEXT NOT NULL CHECK(json_valid(request_json)),
  at TEXT NOT NULL,
  response_json TEXT CHECK(response_json IS NULL OR json_valid(response_json))
);

CREATE TABLE personal_memory_tasks (
  project_id TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES users(id),
  task_id TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  consumed_operation TEXT,
  PRIMARY KEY(project_id, person_id, task_id)
);

CREATE TABLE project_access_versions (
  project_id TEXT PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  write_nonce TEXT
);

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

CREATE TABLE project_content_gone (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  pattern TEXT NOT NULL,
  PRIMARY KEY (project_id, pattern)
);

CREATE TABLE project_content_heads (
  project_id TEXT PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  generation TEXT NOT NULL DEFAULT '',
  config_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config_json)),
  icon_tag TEXT,
  icon_type TEXT,
  synced_revision INTEGER NOT NULL DEFAULT 0 CHECK (synced_revision >= 0),
  manifest_etag TEXT,
  updated_at_ms INTEGER NOT NULL DEFAULT 0,
  CHECK ((icon_tag IS NULL AND icon_type IS NULL) OR (icon_tag IS NOT NULL AND icon_type IS NOT NULL AND icon_tag <> '' AND icon_type <> ''))
);
`;
