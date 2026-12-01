export const SCHEMA_TABLES_PART_3 = `CREATE TABLE project_content_versions (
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

CREATE TABLE project_creations (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES users(id),
  project_id TEXT NOT NULL UNIQUE,
  template_project_id TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  request_json TEXT NOT NULL CHECK(json_valid(request_json)),
  project_json TEXT NOT NULL CHECK(json_valid(project_json)),
  template_json TEXT NOT NULL CHECK(json_valid(template_json)),
  template_manifest_json TEXT CHECK(template_manifest_json IS NULL OR json_valid(template_manifest_json)),
  template_digest TEXT,
  source_key TEXT NOT NULL,
  source_generation INTEGER NOT NULL,
  proof_json TEXT NOT NULL CHECK(json_valid(proof_json)),
  source_policy_json TEXT NOT NULL CHECK(json_valid(source_policy_json)),
  nonce TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK(state IN ('running','uncertain','completed')),
  created_at_ms INTEGER NOT NULL,
  completed_at_ms INTEGER,
  result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
  UNIQUE(person_id,request_id)
);

CREATE TABLE project_creation_steps (
  creation_id TEXT NOT NULL REFERENCES project_creations(id),
  step_id TEXT NOT NULL,
  nonce TEXT NOT NULL UNIQUE,
  request_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('claimed','completed')),
  result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
  PRIMARY KEY(creation_id,step_id)
);

CREATE TABLE project_domains (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  domain TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  verification_token TEXT NOT NULL,
  verified_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE project_external_tile_hosts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  label TEXT,
  allow_server_actions INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  UNIQUE(project_id, url)
);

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

CREATE TABLE project_io_assert(required INTEGER NOT NULL);

CREATE TABLE project_io_operations (
  operation_id TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  capability_hash TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  target_name TEXT NOT NULL,
  permission TEXT NOT NULL CHECK (permission IN ('code.edit','code.release','services.manage','services.defaults')),
  source_key TEXT NOT NULL,
  source_generation INTEGER NOT NULL,
  provider_generation TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  credential_key TEXT NOT NULL,
  original_proof TEXT NOT NULL CHECK (json_valid(original_proof)),
  source_policy TEXT CHECK (source_policy IS NULL OR json_valid(source_policy)),
  credential_end_ms INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active','uncertain','completed')),
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE project_io_catalogues (
  operation_id TEXT PRIMARY KEY REFERENCES project_io_operations(operation_id),
  brand TEXT,
  authority_json TEXT NOT NULL CHECK(json_valid(authority_json)),
  deadline_ms INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','uncertain','completed'))
);

CREATE TABLE project_io_catalogue_projects (
  operation_id TEXT NOT NULL REFERENCES project_io_catalogues(operation_id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  source_key TEXT,
  previous_generation INTEGER NOT NULL,
  next_generation INTEGER NOT NULL,
  PRIMARY KEY(operation_id,project_id),
  CHECK(next_generation=previous_generation+1)
);

CREATE TABLE project_io_configuration_steps (
  operation_id TEXT NOT NULL REFERENCES project_io_operations(operation_id),
  step_id TEXT NOT NULL,
  previous_generation INTEGER NOT NULL,
  next_generation INTEGER NOT NULL,
  PRIMARY KEY(operation_id,step_id),
  CHECK(next_generation IN(previous_generation,previous_generation+1))
);

CREATE TABLE project_io_palette_ensures (
  operation_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  brand TEXT NOT NULL,
  credential_key TEXT NOT NULL,
  source_key TEXT,
  previous_generation INTEGER NOT NULL,
  next_generation INTEGER,
  authority_json TEXT NOT NULL CHECK(json_valid(authority_json)),
  created_at_ms INTEGER NOT NULL
, palette_id TEXT);

CREATE TABLE project_io_steps (
  operation_id TEXT NOT NULL REFERENCES project_io_operations(operation_id),
  step_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('claimed','confirmed','uncertain')),
  started_at_ms INTEGER NOT NULL,
  result_status INTEGER,
  PRIMARY KEY(operation_id,step_id)
);

CREATE TABLE project_journal (
  project_id TEXT NOT NULL REFERENCES projects (id),
  at TEXT NOT NULL,
  by_via TEXT NOT NULL,
  by_login TEXT NOT NULL,
  -- assistant | editor
  source TEXT NOT NULL,
  -- what changed it: the tool's or the action's name
  action TEXT NOT NULL,
  summary TEXT NOT NULL
);

CREATE TABLE project_media_storage_bindings (
 project_id TEXT PRIMARY KEY REFERENCES projects(id),
 binding_id TEXT NOT NULL UNIQUE,
 profile_id TEXT NOT NULL,
 physical_fingerprint TEXT NOT NULL CHECK(length(physical_fingerprint)=64),
 endpoint TEXT NOT NULL,
 private_bucket TEXT NOT NULL,
 private_prefix TEXT NOT NULL CHECK(private_prefix<>''),
 public_bucket TEXT NOT NULL,
 public_prefix TEXT NOT NULL CHECK(public_prefix<>''),
 public_base TEXT NOT NULL,
 created_at_ms INTEGER NOT NULL,
 CHECK(private_bucket<>public_bucket)
);

CREATE TABLE project_resource_catalogues (
  project_id TEXT PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  source_key TEXT,
  source_generation INTEGER NOT NULL DEFAULT 1 CHECK (source_generation > 0 AND source_generation < 9007199254740991),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0 AND revision < 9007199254740991),
  operations_hash TEXT,
  operations_json TEXT CHECK (operations_json IS NULL OR json_valid(operations_json)),
  checked_at_ms INTEGER,
  expires_at_ms INTEGER,
  CHECK ((operations_hash IS NULL AND operations_json IS NULL AND checked_at_ms IS NULL AND expires_at_ms IS NULL)
    OR (source_key IS NOT NULL AND operations_hash IS NOT NULL AND operations_json IS NOT NULL
      AND checked_at_ms IS NOT NULL AND expires_at_ms > checked_at_ms))
);
`;
