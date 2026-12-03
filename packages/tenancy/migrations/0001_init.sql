-- Mosetta tenancy registry baseline schema (tables).

CREATE TABLE "users" (
  id TEXT PRIMARY KEY,
  -- how they are shown: the sign-in they last came by, and their login there
  via TEXT NOT NULL,
  login TEXT NOT NULL,
  -- how many projects the person may own; NULL — nobody set it: a newcomer's limit is theirs
  project_limit INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE "access_tokens" (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users (id),
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_used_at TEXT,
  scope TEXT
);

CREATE TABLE "github_installations" (
  user_id TEXT NOT NULL REFERENCES users (id),
  installation_id INTEGER NOT NULL,
  -- the account it is installed on (a login or an organization)
  account TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, installation_id)
);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  -- the project's address: <subdomain>.<platform domain>
  subdomain TEXT NOT NULL UNIQUE,
  -- provisioning | active | suspended | deleting
  status TEXT NOT NULL,
  -- shared (the platform's common worker) | dedicated (a worker of its own)
  mode TEXT NOT NULL,
  -- NULL: the platform's shared bucket
  storage_bucket TEXT,
  storage_prefix TEXT NOT NULL,
  created_at TEXT NOT NULL
, public_origin TEXT, namespace TEXT, disabled_distributions TEXT, icon TEXT, ready INTEGER NOT NULL DEFAULT 1 CHECK (ready IN (0,1)));

CREATE TABLE project_roles (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  allowances TEXT NOT NULL CHECK (json_valid(allowances)),
  includes TEXT NOT NULL CHECK (json_valid(includes)),
  PRIMARY KEY (project_id, id)
);

CREATE TABLE grants (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users (id),
  role_id TEXT NOT NULL,
  PRIMARY KEY (project_id, user_id, role_id),
  FOREIGN KEY (project_id, role_id) REFERENCES project_roles (project_id, id)
);

CREATE TABLE identities (
  user_id TEXT NOT NULL REFERENCES users (id),
  issuer TEXT NOT NULL,
  subject TEXT,
  -- how the provider calls them now — kept as the last sign-in said
  login TEXT NOT NULL,
  created_at TEXT NOT NULL,
  -- the last sign-in by it; NULL — none yet
  seen_at TEXT
);

CREATE TABLE identity_sessions (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('session', 'program')),
  grant_id TEXT,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER, client_id TEXT CHECK (client_id IS NULL OR kind = 'program'), dismissed_at INTEGER,
  CHECK (expires_at > created_at),
  CHECK ((kind = 'session' AND grant_id IS NULL) OR (kind = 'program' AND grant_id IS NOT NULL))
);

CREATE TABLE identity_authorization_requests (
  hash TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('browser', 'program')),
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  state TEXT NOT NULL,
  label TEXT NOT NULL,
  resource TEXT,
  browser_project_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  person_id TEXT REFERENCES users (id) ON DELETE CASCADE,
  session_id TEXT REFERENCES identity_sessions (id) ON DELETE CASCADE,
  templates TEXT,
  CHECK (expires_at > created_at),
  CHECK ((person_id IS NULL AND session_id IS NULL AND templates IS NULL)
      OR (person_id IS NOT NULL AND session_id IS NOT NULL AND templates IS NOT NULL))
);

CREATE TABLE identity_bootstrap (
  issuer TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_subject TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES users (id),
  created_at TEXT NOT NULL,
  bound_subject TEXT,
  bound_at TEXT,
  PRIMARY KEY (issuer, provider, provider_subject),
  UNIQUE (issuer, person_id),
  UNIQUE (issuer, bound_subject),
  CHECK ((bound_subject IS NULL AND bound_at IS NULL) OR (bound_subject IS NOT NULL AND bound_at IS NOT NULL))
);

CREATE TABLE identity_codes (
  hash TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('browser', 'program')),
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES identity_sessions (id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  ceiling TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  CHECK (expires_at > created_at),
  CHECK ((mode = 'browser' AND ceiling IS NULL) OR (mode = 'program' AND ceiling IS NOT NULL))
);

CREATE TABLE identity_device_attempts (
  key_hash TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL,
  hits INTEGER NOT NULL
);

CREATE TABLE identity_oauth_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  grant_types TEXT NOT NULL
);

CREATE TABLE identity_devices (
  hash TEXT PRIMARY KEY,
  user_hash TEXT NOT NULL UNIQUE,
  state_hash TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL REFERENCES identity_oauth_clients(id),
  challenge TEXT NOT NULL,
  authorization_nonce TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  interval_seconds INTEGER NOT NULL,
  next_poll_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','approved','denied')),
  code TEXT,
  consumed_at INTEGER,
  poll_result TEXT NOT NULL DEFAULT 'pending' CHECK(poll_result IN ('pending','approved','denied','slow_down'))
);

CREATE TABLE identity_grants (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES identity_sessions (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('program', 'delegated')),
  audience TEXT NOT NULL,
  ceiling TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  parent_id TEXT REFERENCES identity_grants (id),
  parent_token_id TEXT,
  CHECK (expires_at > issued_at),
  CHECK ((kind = 'program' AND parent_id IS NULL AND parent_token_id IS NULL)
      OR (kind = 'delegated' AND parent_token_id IS NOT NULL))
);

CREATE TABLE identity_refresh (
  hash TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES identity_sessions (id) ON DELETE CASCADE,
  used_at INTEGER,
  previous_hash TEXT UNIQUE
);

CREATE TABLE identity_session_activity (
  session_id TEXT PRIMARY KEY REFERENCES identity_sessions (id) ON DELETE CASCADE,
  person_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  last_verified_at_ms INTEGER NOT NULL CHECK (last_verified_at_ms >= 0),
  last_verified_kind TEXT NOT NULL CHECK (last_verified_kind IN ('session', 'program', 'delegated'))
);

CREATE TABLE "media_preview_leases" (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  operation_id TEXT,
  preview_token TEXT NOT NULL,
  assets_json TEXT NOT NULL CHECK (json_valid(assets_json)),
  expires_at_ms INTEGER NOT NULL
);

CREATE TABLE project_scopes (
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

CREATE TABLE project_resources (
  project_id TEXT NOT NULL REFERENCES projects (id),
  id TEXT NOT NULL,
  -- github | web
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  -- what the kind needs, as JSON: a repository's full name and the installation that reads it; an address
  ref TEXT NOT NULL,
  -- who linked it: a repository is read through their installation of the platform's GitHub app
  added_via TEXT NOT NULL,
  added_login TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (project_id, id)
);

CREATE TABLE project_retirements (
 project_id TEXT PRIMARY KEY REFERENCES projects(id),
 retirement_id TEXT NOT NULL UNIQUE,
 nonce TEXT NOT NULL UNIQUE,
 person_id TEXT NOT NULL REFERENCES users(id),
 credential_key TEXT NOT NULL,
 original_proof TEXT NOT NULL CHECK(json_valid(original_proof)),
 authority_json TEXT NOT NULL CHECK(json_valid(authority_json)),
 request_digest TEXT NOT NULL,
 descriptor_json TEXT NOT NULL CHECK(json_valid(descriptor_json)),
 subdomain TEXT NOT NULL,
 namespace TEXT NOT NULL,
 retired_at_ms INTEGER NOT NULL
);

CREATE TABLE project_secrets (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  name TEXT NOT NULL,
  value TEXT NOT NULL,
  is_secret INTEGER NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  -- `<via>:<login>` of whoever set it last
  updated_by TEXT,
  PRIMARY KEY (project_id, scope, name)
);

CREATE TABLE root_source_deployments (
  deployment_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
);

CREATE TABLE root_source_pins (
  deployment_id TEXT NOT NULL REFERENCES root_source_deployments(deployment_id),
  slot TEXT NOT NULL CHECK (slot IN ('personal', 'platform', 'content')),
  pin_id TEXT NOT NULL,
  module_id TEXT NOT NULL,
  path TEXT NOT NULL,
  provider TEXT,
  integrity TEXT NOT NULL,
  source_url TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  PRIMARY KEY (deployment_id, slot, pin_id)
);

CREATE TABLE service_technical_attempts (
 proof_digest TEXT PRIMARY KEY,
 consumer_project_id TEXT REFERENCES projects(id),
 consumer_source_key TEXT,
 consumer_generation INTEGER,
 publisher_project_id TEXT REFERENCES projects(id),
 publisher_source_key TEXT,
 publisher_generation INTEGER,
 consumer_origin TEXT NOT NULL,
 publisher_origin TEXT NOT NULL,
 brand TEXT NOT NULL,
 version TEXT NOT NULL,
 grant_json TEXT NOT NULL CHECK(json_valid(grant_json)),
 expires_at_ms INTEGER NOT NULL,
 state TEXT NOT NULL CHECK(state IN('active','uncertain','completed')),
 publisher_state TEXT NOT NULL CHECK(publisher_state IN('none','claimed','completed','uncertain')),
 installation_id TEXT,
 CHECK(consumer_project_id IS NOT NULL OR publisher_project_id IS NOT NULL),
 CHECK((consumer_project_id IS NULL AND consumer_source_key IS NULL AND consumer_generation IS NULL) OR (consumer_project_id IS NOT NULL AND consumer_source_key IS NOT NULL AND consumer_generation IS NOT NULL)),
 CHECK((publisher_project_id IS NULL AND publisher_source_key IS NULL AND publisher_generation IS NULL) OR (publisher_project_id IS NOT NULL AND publisher_source_key IS NOT NULL AND publisher_generation IS NOT NULL))
);

CREATE TABLE sign_in_requests (
  user_code TEXT PRIMARY KEY,
  poll_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  -- who approved it; NULL — nobody yet
  approved_by TEXT REFERENCES users (id)
);

-- Views and indexes.

CREATE VIEW project_invitation_audit AS SELECT id AS invitation_id, project_id, issuer_id, issuer_session_id,
  issuer_grant_id, role_ids, json_extract(origin_json, '$.provenance.proof.via') AS through_json,
  json_extract(origin_json, '$.provenance.catalogue') AS issued_source_json,
  created_at_ms, expires_at_ms, state AS result, accepted_by, changed_by, changed_at_ms
FROM project_invitations;

CREATE INDEX access_tokens_by_user ON access_tokens (user_id);

CREATE INDEX grants_by_user ON grants (user_id);

CREATE INDEX identities_by_login ON identities (issuer, login);

CREATE UNIQUE INDEX identities_by_subject ON identities (issuer, subject);

CREATE INDEX identities_by_user ON identities (user_id);

CREATE INDEX identity_activity_by_person ON identity_session_activity (person_id, last_verified_at_ms);

CREATE INDEX identity_authorization_requests_by_expiry ON identity_authorization_requests (expires_at);

CREATE INDEX identity_codes_by_expiry ON identity_codes (expires_at);

CREATE INDEX identity_devices_expiry ON identity_devices(expires_at);

CREATE INDEX identity_grants_by_person ON identity_grants (person_id, issued_at);

CREATE INDEX identity_grants_by_session ON identity_grants (session_id);

CREATE INDEX identity_refresh_by_session ON identity_refresh (session_id);

CREATE INDEX identity_sessions_by_person ON identity_sessions (person_id, created_at);

CREATE INDEX oidc_attempts_by_expiry ON oidc_attempts (expires_at);

CREATE INDEX palette_attachments_by_brand ON palette_attachments (brand);

CREATE UNIQUE INDEX project_content_entities_active_name ON project_content_entities (project_id, kind, name) WHERE deleted = 0;

CREATE INDEX project_content_entities_lookup ON project_content_entities (project_id, kind, name, deleted);

CREATE INDEX project_creations_by_template ON project_creations(template_project_id);

CREATE INDEX project_creations_held_by_person ON project_creations(person_id,state);

CREATE INDEX project_domains_by_project ON project_domains(project_id);

CREATE INDEX project_external_tile_hosts_by_project ON project_external_tile_hosts(project_id);

CREATE INDEX project_invitations_pending ON project_invitations (project_id, state, expires_at_ms);

CREATE INDEX project_io_catalogue_project ON project_io_catalogue_projects(project_id,operation_id);

CREATE INDEX project_io_project_state ON project_io_operations(project_id,state,target_name);

CREATE INDEX project_journal_by_project ON project_journal (project_id, at);

CREATE INDEX project_retirements_actor ON project_retirements(person_id,retired_at_ms);

CREATE UNIQUE INDEX projects_namespace ON projects (namespace);

CREATE UNIQUE INDEX resource_active_lookup ON resource_ownership (project_id, kind, lookup_key) WHERE state = 'live';

CREATE INDEX service_technical_consumer ON service_technical_attempts(consumer_project_id,state);

CREATE UNIQUE INDEX service_technical_pending_pair ON service_technical_attempts(consumer_origin,publisher_origin,brand) WHERE state<>'completed';

CREATE INDEX service_technical_publisher ON service_technical_attempts(publisher_project_id,state);

CREATE UNIQUE INDEX tile_palettes_id ON tile_palettes(id);

-- Triggers.

CREATE TRIGGER media_preview_lease_immutable BEFORE UPDATE ON media_preview_leases BEGIN
  SELECT RAISE(ABORT, 'media preview lease is immutable');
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

CREATE TRIGGER media_saved_immutable BEFORE UPDATE ON media_saved_resources BEGIN
  SELECT RAISE(ABORT, 'saved media is immutable');
END;

CREATE TRIGGER media_storage_binding_immutable BEFORE UPDATE ON project_media_storage_bindings BEGIN
 SELECT RAISE(ABORT,'Media physical binding cannot change');
END;

CREATE TRIGGER media_storage_binding_retained BEFORE DELETE ON project_media_storage_bindings BEGIN
 SELECT RAISE(ABORT,'Media physical binding is retained');
END;

CREATE TRIGGER media_ticket_immutable BEFORE UPDATE ON media_upload_tickets BEGIN
  SELECT RAISE(ABORT, 'media ticket is immutable');
END;

CREATE TRIGGER media_ticket_known_storage BEFORE INSERT ON media_upload_tickets
WHEN NOT EXISTS (SELECT 1 FROM project_media_storage_bindings b WHERE b.project_id = NEW.project_id)
BEGIN
  SELECT RAISE(ABORT, 'Media requires a known physical binding');
END;

CREATE TRIGGER personal_memory_command AFTER INSERT ON personal_memory_operations BEGIN
  INSERT INTO personal_memory_conversations(project_id,person_id,conversation_id,title,state_json,updated_at,operation_id)
    SELECT NEW.project_id,NEW.person_id,json_extract(NEW.request_json,'$.id'),json_extract(NEW.request_json,'$.title'),
      json_extract(NEW.request_json,'$.state'),NEW.at,NEW.operation_id WHERE NEW.command='keep'
    ON CONFLICT(project_id,person_id,conversation_id) DO UPDATE SET title=excluded.title,state_json=excluded.state_json,
      updated_at=excluded.updated_at,operation_id=excluded.operation_id;
  DELETE FROM personal_memory_conversations WHERE NEW.command='remove' AND project_id=NEW.project_id AND person_id=NEW.person_id
    AND conversation_id=json_extract(NEW.request_json,'$.id');
  DELETE FROM personal_memory_conversations WHERE NEW.command='keep' AND project_id=NEW.project_id AND person_id=NEW.person_id
    AND conversation_id IN (SELECT conversation_id FROM personal_memory_conversations WHERE project_id=NEW.project_id AND person_id=NEW.person_id
      ORDER BY updated_at DESC,operation_id DESC,conversation_id LIMIT -1 OFFSET 50);
  UPDATE personal_memory_operations SET response_json=(SELECT json_object('task',json_extract(payload_json,'$.task'),
      'from',json_extract(payload_json,'$.from')) FROM personal_memory_tasks WHERE project_id=NEW.project_id AND person_id=NEW.person_id
      AND consumed_operation IS NULL ORDER BY task_id LIMIT 1) WHERE operation_id=NEW.operation_id AND NEW.command='take';
  UPDATE personal_memory_tasks SET consumed_operation=NEW.operation_id WHERE NEW.command='take' AND project_id=NEW.project_id AND person_id=NEW.person_id
    AND task_id=(SELECT task_id FROM personal_memory_tasks WHERE project_id=NEW.project_id AND person_id=NEW.person_id
      AND consumed_operation IS NULL ORDER BY task_id LIMIT 1);
  UPDATE personal_memory_operations SET response_json=COALESCE(response_json,'null') WHERE operation_id=NEW.operation_id AND NEW.command='take';
  UPDATE personal_memory_operations SET response_json=(SELECT json_group_array(json_object('id',conversation_id,'title',title,'updatedAt',updated_at))
    FROM (SELECT conversation_id,title,updated_at FROM personal_memory_conversations WHERE project_id=NEW.project_id AND person_id=NEW.person_id
      ORDER BY updated_at DESC,operation_id DESC,conversation_id)) WHERE operation_id=NEW.operation_id AND NEW.command IN ('keep','remove');
END;

CREATE TRIGGER personal_memory_operation_immutable BEFORE UPDATE OF operation_id,project_id,person_id,command,request_digest,request_json,at
  ON personal_memory_operations BEGIN SELECT RAISE(ABORT,'personal operation is immutable'); END;

CREATE TRIGGER project_creation_immutable BEFORE UPDATE OF id,request_id,person_id,project_id,template_project_id,request_digest,request_json,project_json,template_json,source_key,source_generation,proof_json,source_policy_json,nonce,created_at_ms ON project_creations BEGIN
 SELECT RAISE(ABORT,'Project creation intent is immutable');
END;

CREATE TRIGGER project_creation_manifest_immutable BEFORE UPDATE OF template_manifest_json,template_digest ON project_creations
WHEN OLD.template_digest IS NOT NULL BEGIN SELECT RAISE(ABORT,'Template manifest is immutable'); END;

CREATE TRIGGER project_creation_retained BEFORE DELETE ON project_creations BEGIN SELECT RAISE(ABORT,'Project creation receipts are retained'); END;

CREATE TRIGGER project_creation_step_immutable BEFORE UPDATE OF creation_id,step_id,nonce,request_digest ON project_creation_steps BEGIN
 SELECT RAISE(ABORT,'Project creation step is immutable');
END;

CREATE TRIGGER project_creation_step_retained BEFORE DELETE ON project_creation_steps BEGIN SELECT RAISE(ABORT,'Project creation steps are retained'); END;

CREATE TRIGGER project_creation_step_transition BEFORE UPDATE OF state ON project_creation_steps
WHEN OLD.state = 'completed' AND NEW.state <> OLD.state BEGIN SELECT RAISE(ABORT,'Project creation step cannot be replayed'); END;

CREATE TRIGGER project_creation_transition BEFORE UPDATE OF state ON project_creations
WHEN OLD.state <> 'running' AND NEW.state <> OLD.state BEGIN SELECT RAISE(ABORT,'Project creation cannot be restarted'); END;

CREATE TRIGGER project_invitation_history BEFORE DELETE ON project_invitations BEGIN
  SELECT RAISE(ABORT, 'invitation history is retained');
END;

CREATE TRIGGER project_invitation_immutable BEFORE UPDATE OF id, project_id, secret_hash, issuer_id, issuer_session_id,
  issuer_grant_id, role_ids, ceiling, origin_json, created_at_ms, expires_at_ms ON project_invitations BEGIN
  SELECT RAISE(ABORT, 'invitation intent is immutable');
END;

CREATE TRIGGER project_invitation_terminal BEFORE UPDATE OF state, accepted_by, changed_by, changed_at_ms ON project_invitations
WHEN OLD.state <> 'pending' BEGIN
  SELECT RAISE(ABORT, 'invitation is terminal');
END;

CREATE TRIGGER project_io_attachment_delete BEFORE DELETE ON palette_attachments
WHEN EXISTS(SELECT 1 FROM project_io_catalogues t WHERE t.brand=OLD.brand AND t.state<>'completed')
BEGIN SELECT RAISE(ABORT,'palette publication pending'); END;

CREATE TRIGGER project_io_attachment_insert BEFORE INSERT ON palette_attachments
WHEN EXISTS(SELECT 1 FROM project_io_catalogues t WHERE t.brand=NEW.brand AND t.state<>'completed')
BEGIN SELECT RAISE(ABORT,'palette publication pending'); END;

CREATE TRIGGER project_io_attachment_update BEFORE UPDATE ON palette_attachments
WHEN EXISTS(SELECT 1 FROM project_io_catalogues t WHERE t.brand IN(OLD.brand,NEW.brand) AND t.state<>'completed')
BEGIN SELECT RAISE(ABORT,'palette publication pending'); END;

CREATE TRIGGER project_io_catalogue_projects_retained BEFORE DELETE ON project_io_catalogue_projects BEGIN SELECT RAISE(ABORT,'Project I/O history is retained'); END;

CREATE TRIGGER project_io_catalogues_retained BEFORE DELETE ON project_io_catalogues BEGIN SELECT RAISE(ABORT,'Project I/O history is retained'); END;

CREATE TRIGGER project_io_configuration_steps_retained BEFORE DELETE ON project_io_configuration_steps BEGIN SELECT RAISE(ABORT,'Project I/O history is retained'); END;

CREATE TRIGGER project_io_operation_identity BEFORE UPDATE OF
  nonce,capability_hash,project_id,target_name,permission,source_key,source_generation,provider_generation,
  payload_digest,credential_key,original_proof,source_policy,credential_end_ms,created_at_ms
ON project_io_operations BEGIN SELECT RAISE(ABORT,'project I/O identity is immutable'); END;

CREATE TRIGGER project_io_operations_retained BEFORE DELETE ON project_io_operations BEGIN SELECT RAISE(ABORT,'Project I/O history is retained'); END;

CREATE TRIGGER project_io_palette_ensure AFTER INSERT ON project_io_palette_ensures BEGIN
  INSERT INTO project_io_assert(required) SELECT NULL WHERE EXISTS(
    SELECT 1 FROM projects other WHERE other.id <> NEW.project_id AND COALESCE(other.namespace, other.subdomain) = NEW.brand
  );
  INSERT INTO tile_palettes(id, brand, project_id, created_at)
    VALUES(COALESCE(NEW.palette_id, 'pal_' || lower(hex(randomblob(12)))), NEW.brand, NEW.project_id, NEW.created_at_ms)
    ON CONFLICT(brand) DO NOTHING;
  INSERT INTO project_io_assert(required) SELECT NULL WHERE NOT EXISTS(
    SELECT 1 FROM tile_palettes WHERE brand = NEW.brand AND project_id = NEW.project_id
  );
  INSERT INTO palette_attachments(project_id, brand, attached_at) VALUES(NEW.project_id, NEW.brand, NEW.created_at_ms)
    ON CONFLICT(project_id, brand) DO NOTHING;
  UPDATE project_io_palette_ensures SET next_generation = (SELECT source_generation FROM project_resource_catalogues WHERE project_id = NEW.project_id)
    WHERE operation_id = NEW.operation_id;
  INSERT INTO project_io_assert(required) SELECT NULL WHERE NOT EXISTS(
    SELECT 1 FROM project_io_palette_ensures WHERE operation_id = NEW.operation_id
      AND next_generation IN (previous_generation, previous_generation + 1)
  );
END;

CREATE TRIGGER project_io_palette_ensures_retained BEFORE DELETE ON project_io_palette_ensures BEGIN SELECT RAISE(ABORT,'Project I/O history is retained'); END;

CREATE TRIGGER project_io_step_identity BEFORE UPDATE OF nonce,request_digest,started_at_ms
ON project_io_steps BEGIN SELECT RAISE(ABORT,'project I/O step is immutable'); END;

CREATE TRIGGER project_io_steps_retained BEFORE DELETE ON project_io_steps BEGIN SELECT RAISE(ABORT,'Project I/O history is retained'); END;

CREATE TRIGGER project_ready_monotone BEFORE UPDATE OF ready ON projects
WHEN OLD.ready=1 AND NEW.ready<>1 BEGIN SELECT RAISE(ABORT,'Project readiness cannot be reset'); END;

CREATE TRIGGER project_retired_no_delete BEFORE DELETE ON projects
WHEN EXISTS(SELECT 1 FROM project_retirements WHERE project_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'Retired project is retained'); END;

CREATE TRIGGER project_retired_no_rebind BEFORE UPDATE OF id,subdomain,namespace,storage_bucket,storage_prefix,mode,public_origin ON projects
WHEN EXISTS(SELECT 1 FROM project_retirements WHERE project_id=OLD.id)
 AND (NEW.id IS NOT OLD.id OR NEW.subdomain IS NOT OLD.subdomain OR NEW.namespace IS NOT OLD.namespace
 OR NEW.storage_bucket IS NOT OLD.storage_bucket OR NEW.storage_prefix IS NOT OLD.storage_prefix
 OR NEW.mode IS NOT OLD.mode OR NEW.public_origin IS NOT OLD.public_origin)
BEGIN SELECT RAISE(ABORT,'Retired project address and storage are retained'); END;

CREATE TRIGGER project_retired_no_restore BEFORE UPDATE OF status ON projects
WHEN EXISTS(SELECT 1 FROM project_retirements WHERE project_id=OLD.id) AND NEW.status<>'deleting'
BEGIN SELECT RAISE(ABORT,'Retired project cannot be restored'); END;

CREATE TRIGGER project_subdomain_immutable BEFORE UPDATE OF subdomain ON projects
WHEN NEW.subdomain IS NOT OLD.subdomain
BEGIN SELECT RAISE(ABORT,'Project subdomain is immutable'); END;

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

CREATE TRIGGER project_retirements_immutable BEFORE UPDATE ON project_retirements BEGIN SELECT RAISE(ABORT,'Project retirement is immutable'); END;

CREATE TRIGGER project_retirements_retained BEFORE DELETE ON project_retirements BEGIN SELECT RAISE(ABORT,'Project retirement is retained'); END;

CREATE TRIGGER resource_catalogue_attachment_delete AFTER DELETE ON palette_attachments BEGIN
  UPDATE project_resource_catalogues SET source_generation = source_generation + 1,
    operations_hash = NULL, operations_json = NULL, checked_at_ms = NULL, expires_at_ms = NULL WHERE project_id = OLD.project_id;
END;

CREATE TRIGGER resource_catalogue_attachment_insert AFTER INSERT ON palette_attachments BEGIN
  UPDATE project_resource_catalogues SET source_generation = source_generation + 1,
    operations_hash = NULL, operations_json = NULL, checked_at_ms = NULL, expires_at_ms = NULL WHERE project_id = NEW.project_id;
END;

CREATE TRIGGER resource_catalogue_attachment_update AFTER UPDATE ON palette_attachments BEGIN
  UPDATE project_resource_catalogues SET source_generation = source_generation + 1,
    operations_hash = NULL, operations_json = NULL, checked_at_ms = NULL, expires_at_ms = NULL WHERE project_id IN (OLD.project_id, NEW.project_id);
END;

CREATE TRIGGER resource_catalogue_palette_update AFTER UPDATE ON tile_palettes BEGIN
  UPDATE project_resource_catalogues SET source_generation = source_generation + 1,
    operations_hash = NULL, operations_json = NULL, checked_at_ms = NULL, expires_at_ms = NULL
  WHERE project_id IN (SELECT project_id FROM palette_attachments WHERE brand IN (OLD.brand, NEW.brand));
END;

CREATE TRIGGER resource_catalogue_project_insert AFTER INSERT ON projects BEGIN
  INSERT INTO project_resource_catalogues (project_id) VALUES (NEW.id);
END;

CREATE TRIGGER resource_catalogue_project_update AFTER UPDATE ON projects
WHEN OLD.subdomain IS NOT NEW.subdomain OR OLD.namespace IS NOT NEW.namespace OR OLD.status IS NOT NEW.status
  OR OLD.mode IS NOT NEW.mode OR OLD.storage_bucket IS NOT NEW.storage_bucket OR OLD.storage_prefix IS NOT NEW.storage_prefix
  OR OLD.public_origin IS NOT NEW.public_origin OR OLD.disabled_distributions IS NOT NEW.disabled_distributions
BEGIN
  UPDATE project_resource_catalogues SET source_generation = source_generation + 1,
    operations_hash = NULL, operations_json = NULL, checked_at_ms = NULL, expires_at_ms = NULL
  WHERE project_id = NEW.id OR project_id IN (SELECT a.project_id FROM palette_attachments a
    JOIN tile_palettes p ON p.brand = a.brand WHERE p.project_id = NEW.id);
END;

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

CREATE TRIGGER root_source_deployment_identity BEFORE UPDATE OF deployment_id ON root_source_deployments
BEGIN SELECT RAISE(ABORT,'Root source deployment identity is immutable'); END;

CREATE TRIGGER root_source_deployment_retention BEFORE DELETE ON root_source_deployments
BEGIN SELECT RAISE(ABORT,'Root source deployment history cannot be deleted'); END;

CREATE TRIGGER root_source_deployment_revision BEFORE UPDATE OF revision ON root_source_deployments
WHEN NEW.revision <= OLD.revision BEGIN SELECT RAISE(ABORT,'Root source revision must increase'); END;

CREATE TRIGGER root_source_deployment_toggle AFTER UPDATE OF enabled ON root_source_deployments
WHEN NEW.enabled IS NOT OLD.enabled AND NEW.revision = OLD.revision BEGIN
  UPDATE root_source_deployments SET revision = revision + 1 WHERE deployment_id = NEW.deployment_id;
END;

CREATE TRIGGER root_source_pin_delete AFTER DELETE ON root_source_pins BEGIN
  UPDATE root_source_deployments SET revision = revision + 1 WHERE deployment_id = OLD.deployment_id;
END;

CREATE TRIGGER root_source_pin_insert AFTER INSERT ON root_source_pins BEGIN
  UPDATE root_source_deployments SET revision = revision + 1 WHERE deployment_id = NEW.deployment_id;
END;

CREATE TRIGGER root_source_pin_update AFTER UPDATE ON root_source_pins BEGIN
  UPDATE root_source_deployments SET revision = revision + 1 WHERE deployment_id IN (OLD.deployment_id, NEW.deployment_id);
END;

CREATE TRIGGER scope_access_delete AFTER DELETE ON project_scopes BEGIN
  UPDATE project_access_versions SET revision = revision + 1, write_nonce = NULL WHERE project_id = OLD.project_id;
END;

CREATE TRIGGER scope_access_insert AFTER INSERT ON project_scopes BEGIN
  UPDATE project_access_versions SET revision = revision + 1, write_nonce = NULL WHERE project_id = NEW.project_id;
END;

CREATE TRIGGER scope_access_update AFTER UPDATE ON project_scopes BEGIN
  UPDATE project_access_versions SET revision = revision + 1, write_nonce = NULL WHERE project_id = NEW.project_id;
END;

CREATE TRIGGER service_technical_identity BEFORE UPDATE OF proof_digest,consumer_project_id,consumer_source_key,consumer_generation,publisher_project_id,publisher_source_key,publisher_generation,consumer_origin,publisher_origin,brand,version,grant_json,expires_at_ms ON service_technical_attempts
 BEGIN SELECT RAISE(ABORT,'Technical intent is immutable'); END;

CREATE TRIGGER service_technical_publisher_terminal BEFORE UPDATE OF publisher_state ON service_technical_attempts
 WHEN NEW.publisher_state<>OLD.publisher_state AND NOT(
 (OLD.publisher_state='none' AND NEW.publisher_state='claimed') OR
 (OLD.publisher_state='claimed' AND NEW.publisher_state IN('completed','uncertain')))
 BEGIN SELECT RAISE(ABORT,'Technical publisher claim cannot restart'); END;

CREATE TRIGGER service_technical_retained BEFORE DELETE ON service_technical_attempts
 BEGIN SELECT RAISE(ABORT,'Technical intent history is retained'); END;

CREATE TRIGGER service_technical_retirement BEFORE UPDATE OF status ON projects
 WHEN NEW.status='deleting' AND OLD.status<>'deleting' BEGIN
 SELECT CASE WHEN EXISTS(SELECT 1 FROM service_technical_attempts t WHERE t.state<>'completed'
 AND (t.consumer_project_id IN(SELECT OLD.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=OLD.id)
 OR t.publisher_project_id IN(SELECT OLD.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=OLD.id)))
 THEN RAISE(ABORT,'Technical service I/O is pending') END;
END;

CREATE TRIGGER service_technical_source BEFORE UPDATE OF source_key,source_generation ON project_resource_catalogues
 WHEN (NEW.source_key IS NOT OLD.source_key OR NEW.source_generation<>OLD.source_generation)
 AND EXISTS(SELECT 1 FROM service_technical_attempts t WHERE t.state<>'completed'
 AND (t.consumer_project_id=OLD.project_id OR t.publisher_project_id=OLD.project_id))
 BEGIN SELECT RAISE(ABORT,'Technical source is busy'); END;

CREATE TRIGGER service_technical_terminal BEFORE UPDATE OF state ON service_technical_attempts
 WHEN OLD.state<>'active' AND NEW.state<>OLD.state BEGIN SELECT RAISE(ABORT,'Technical intent cannot restart'); END;

-- Baseline origin-based trust policy.
INSERT OR IGNORE INTO root_source_deployments (deployment_id, revision, enabled)
VALUES ('origin-policy-v1', 1, 1);

INSERT OR IGNORE INTO root_source_pins (deployment_id, slot, pin_id, module_id, path, provider, integrity, source_url, enabled)
VALUES
  ('origin-policy-v1', 'content',  '0000000000000000000000000000000000000000000000000000000000000001', 'origin:content',  'modules/origin/content.js',  NULL, 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'https://origin-policy.invalid/content',  1),
  ('origin-policy-v1', 'personal', '0000000000000000000000000000000000000000000000000000000000000002', 'origin:personal', 'modules/origin/personal.js', NULL, 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'https://origin-policy.invalid/personal', 1),
  ('origin-policy-v1', 'platform', '0000000000000000000000000000000000000000000000000000000000000003', 'origin:platform', 'modules/origin/platform.js', NULL, 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'https://origin-policy.invalid/platform', 1);
