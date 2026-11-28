import type { IMigration } from './types';

export const RESOURCE_AUTHORITY_MIGRATIONS: readonly IMigration[] = [
  {
    name: '0025_resource_reservations',
    sql: `-- Internal primary authority only. App SQL must never reach these tables.
CREATE TABLE resource_ownership (
  project_id TEXT NOT NULL REFERENCES projects (id),
  resource_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  lookup_key TEXT NOT NULL,
  incarnation TEXT NOT NULL,
  scope_id TEXT,
  access_version INTEGER NOT NULL CHECK (access_version > 0 AND access_version <= 9007199254740991),
  state TEXT NOT NULL CHECK (state IN ('live', 'tombstone')),
  active_operation_id TEXT REFERENCES resource_mutations (operation_id),
  PRIMARY KEY (project_id, resource_id),
  UNIQUE (project_id, incarnation),
  FOREIGN KEY (project_id, scope_id) REFERENCES project_scopes (project_id, id),
  CHECK ((state = 'live' AND scope_id IS NOT NULL) OR (state = 'tombstone' AND scope_id IS NULL AND active_operation_id IS NULL))
);
CREATE UNIQUE INDEX resource_active_lookup ON resource_ownership (project_id, kind, lookup_key) WHERE state = 'live';

CREATE TABLE resource_mutations (
  operation_id TEXT PRIMARY KEY,
  nonce TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  incarnation TEXT NOT NULL,
  access_version INTEGER NOT NULL CHECK (access_version > 0 AND access_version <= 9007199254740991),
  operation TEXT NOT NULL CHECK (operation IN ('save', 'publish', 'delete', 'move', 'metadata')),
  intent_json TEXT NOT NULL CHECK (json_valid(intent_json)),
  authority_json TEXT NOT NULL CHECK (json_valid(authority_json)),
  credential_key TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  recovery_payload TEXT,
  staging_ref TEXT,
  projection INTEGER NOT NULL CHECK (projection IN (0, 1)),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'uncertain', 'completed', 'cancelled')),
  created_at_ms INTEGER NOT NULL,
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  recovery_evidence TEXT,
  FOREIGN KEY (project_id, resource_id) REFERENCES resource_ownership (project_id, resource_id),
  CHECK ((recovery_payload IS NOT NULL) <> (staging_ref IS NOT NULL))
);
CREATE TABLE resource_projection_locks (
  project_id TEXT PRIMARY KEY REFERENCES projects (id),
  operation_id TEXT NOT NULL UNIQUE REFERENCES resource_mutations (operation_id)
);
CREATE TABLE resource_lookup_locks (
  project_id TEXT NOT NULL REFERENCES projects (id),
  kind TEXT NOT NULL,
  lookup_key TEXT NOT NULL,
  operation_id TEXT NOT NULL UNIQUE REFERENCES resource_mutations (operation_id),
  PRIMARY KEY (project_id, kind, lookup_key)
);
CREATE TRIGGER resource_create_lookup BEFORE INSERT ON resource_ownership
WHEN NEW.state = 'live' AND EXISTS (SELECT 1 FROM resource_lookup_locks l
  WHERE l.project_id = NEW.project_id AND l.kind = NEW.kind AND l.lookup_key = NEW.lookup_key)
BEGIN
  SELECT RAISE(ABORT, 'resource lookup is reserved');
END;

-- A transition may settle an intent but cannot rewrite what was authorized or its caller.
CREATE TRIGGER resource_mutation_immutable BEFORE UPDATE OF
  operation_id, nonce, project_id, resource_id, incarnation, access_version, operation,
  intent_json, authority_json, credential_key, payload_digest, recovery_payload, staging_ref, projection, created_at_ms
ON resource_mutations BEGIN
  SELECT RAISE(ABORT, 'resource mutation intent is immutable');
END;
CREATE TRIGGER resource_identity_immutable BEFORE UPDATE OF project_id, resource_id, kind, incarnation ON resource_ownership BEGIN
  SELECT RAISE(ABORT, 'resource identity is immutable');
END;
-- Lookup/scope changes require the exact completing move/delete intent while its lock is held.
CREATE TRIGGER resource_ownership_transition BEFORE UPDATE OF lookup_key, scope_id, access_version, state ON resource_ownership
WHEN (NEW.lookup_key IS NOT OLD.lookup_key OR NEW.scope_id IS NOT OLD.scope_id
  OR NEW.access_version IS NOT OLD.access_version OR NEW.state IS NOT OLD.state) AND NOT EXISTS (
  SELECT 1 FROM resource_mutations m WHERE m.operation_id = OLD.active_operation_id
    AND m.project_id = OLD.project_id AND m.resource_id = OLD.resource_id AND m.incarnation = OLD.incarnation
    AND m.access_version = OLD.access_version AND m.state = 'completed'
    AND ((m.operation = 'move' AND NEW.state = 'live' AND NEW.access_version = OLD.access_version + 1
      AND NEW.lookup_key = json_extract(m.intent_json, '$.move.lookupKey') AND NEW.scope_id = json_extract(m.intent_json, '$.move.scopeId'))
      OR (m.operation = 'delete' AND NEW.state = 'tombstone' AND NEW.scope_id IS NULL
        AND NEW.lookup_key = OLD.lookup_key AND NEW.access_version = OLD.access_version + 1))
) BEGIN
  SELECT RAISE(ABORT, 'resource ownership requires a completing mutation');
END;
`,
  },
  {
    name: '0026_resource_authority',
    sql: `-- Authoritative known operations. External catalogues are inputs, never a second SQL authority.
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
INSERT INTO project_resource_catalogues (project_id) SELECT id FROM projects;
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
CREATE TRIGGER resource_catalogue_attachment_insert AFTER INSERT ON palette_attachments BEGIN
  UPDATE project_resource_catalogues SET source_generation = source_generation + 1,
    operations_hash = NULL, operations_json = NULL, checked_at_ms = NULL, expires_at_ms = NULL WHERE project_id = NEW.project_id;
END;
CREATE TRIGGER resource_catalogue_attachment_delete AFTER DELETE ON palette_attachments BEGIN
  UPDATE project_resource_catalogues SET source_generation = source_generation + 1,
    operations_hash = NULL, operations_json = NULL, checked_at_ms = NULL, expires_at_ms = NULL WHERE project_id = OLD.project_id;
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

-- One executor wins. No API can reconstruct its runtime handle from this row or an op nonce.
CREATE TABLE resource_execution (
  operation_id TEXT PRIMARY KEY REFERENCES resource_mutations (operation_id),
  claim_nonce TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('owned', 'finished', 'uncertain')),
  step_count INTEGER NOT NULL DEFAULT 0 CHECK (step_count >= 0 AND step_count <= 128),
  claimed_at_ms INTEGER NOT NULL
);
CREATE TABLE resource_execution_steps (
  operation_id TEXT NOT NULL REFERENCES resource_execution (operation_id),
  step_id TEXT NOT NULL,
  step_nonce TEXT NOT NULL UNIQUE,
  step_order INTEGER NOT NULL,
  request_digest TEXT NOT NULL,
  authority_json TEXT NOT NULL CHECK (json_valid(authority_json)),
  state TEXT NOT NULL CHECK (state IN ('claimed', 'completed')),
  claimed_at_ms INTEGER NOT NULL,
  PRIMARY KEY (operation_id, step_id),
  UNIQUE (operation_id, step_order)
);
CREATE TRIGGER resource_execution_uncertain AFTER UPDATE OF state ON resource_mutations
WHEN NEW.state = 'uncertain' BEGIN
  UPDATE resource_execution SET state = 'uncertain' WHERE operation_id = NEW.operation_id;
END;
-- Once an executor could have started I/O, inspection/op nonce cannot finalize around it.
CREATE TRIGGER resource_execution_completion_guard BEFORE UPDATE OF state ON resource_mutations
WHEN OLD.state = 'reserved' AND NEW.state = 'completed'
  AND EXISTS (SELECT 1 FROM resource_execution WHERE operation_id = OLD.operation_id AND state <> 'finished')
BEGIN
  SELECT RAISE(ABORT, 'resource execution is not finished');
END;
CREATE TRIGGER resource_execution_step_immutable BEFORE UPDATE OF operation_id, step_id, step_nonce, step_order, request_digest, authority_json, claimed_at_ms ON resource_execution_steps BEGIN
  SELECT RAISE(ABORT, 'resource execution step is immutable');
END;
`,
  },
  {
    name: '0027_identity_devices',
    sql: `-- Root device authorization reuses program consent and S256 authorization-code exchange.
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
CREATE INDEX identity_devices_expiry ON identity_devices(expires_at);

-- The host supplies a trusted client address; only its hash is kept here.
CREATE TABLE identity_device_attempts (
  key_hash TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL,
  hits INTEGER NOT NULL
);
`,
  },
  {
    name: '0028_content_plans',
    sql: `-- 0027 belongs to the CLI slice. Content initialization and plans never erase old audit rows.
CREATE TABLE resource_initializations (
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  operation_id TEXT NOT NULL UNIQUE REFERENCES resource_mutations (operation_id),
  state TEXT NOT NULL CHECK (state IN ('pending', 'committed', 'aborted')),
  PRIMARY KEY (project_id, resource_id),
  FOREIGN KEY (project_id, resource_id) REFERENCES resource_ownership (project_id, resource_id)
);
CREATE TABLE resource_content_plans (
  operation_id TEXT PRIMARY KEY REFERENCES resource_mutations (operation_id),
  claim_nonce TEXT NOT NULL REFERENCES resource_execution (claim_nonce),
  command_digest TEXT NOT NULL,
  plan_digest TEXT NOT NULL,
  staging_ref TEXT NOT NULL,
  stage_request_digest TEXT NOT NULL,
  steps_json TEXT NOT NULL CHECK (json_valid(steps_json)),
  created_at_ms INTEGER NOT NULL
);
CREATE TRIGGER resource_content_plan_immutable BEFORE UPDATE ON resource_content_plans BEGIN
  SELECT RAISE(ABORT, 'content plan is immutable');
END;
DROP TRIGGER resource_ownership_transition;
CREATE TRIGGER resource_ownership_transition BEFORE UPDATE OF lookup_key, scope_id, access_version, state ON resource_ownership
WHEN (NEW.lookup_key IS NOT OLD.lookup_key OR NEW.scope_id IS NOT OLD.scope_id
  OR NEW.access_version IS NOT OLD.access_version OR NEW.state IS NOT OLD.state) AND NOT EXISTS (
  SELECT 1 FROM resource_mutations m WHERE m.operation_id = OLD.active_operation_id
    AND m.project_id = OLD.project_id AND m.resource_id = OLD.resource_id AND m.incarnation = OLD.incarnation
    AND m.access_version = OLD.access_version
    AND ((m.state = 'completed' AND ((m.operation = 'move' AND NEW.state = 'live' AND NEW.access_version = OLD.access_version + 1
      AND NEW.lookup_key = json_extract(m.intent_json, '$.move.lookupKey') AND NEW.scope_id = json_extract(m.intent_json, '$.move.scopeId'))
      OR (m.operation = 'delete' AND NEW.state = 'tombstone' AND NEW.scope_id IS NULL
        AND NEW.lookup_key = OLD.lookup_key AND NEW.access_version = OLD.access_version + 1)))
      OR (m.state = 'cancelled' AND m.operation = 'save' AND NEW.state = 'tombstone' AND NEW.scope_id IS NULL
        AND NEW.lookup_key = OLD.lookup_key AND NEW.access_version = OLD.access_version + 1
        AND EXISTS (SELECT 1 FROM resource_initializations x WHERE x.project_id = m.project_id AND x.resource_id = m.resource_id
          AND x.operation_id = m.operation_id AND x.state = 'aborted')))
) BEGIN
  SELECT RAISE(ABORT, 'resource ownership requires a completing mutation');
END;
`,
  },
];
