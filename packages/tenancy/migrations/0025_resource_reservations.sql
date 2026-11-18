-- Internal primary authority only. App SQL must never reach these tables.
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
