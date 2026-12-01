export const SCHEMA_TABLES_PART_4 = `CREATE TABLE project_resources (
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
  -- \`<via>:<login>\` of whoever set it last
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
`;
