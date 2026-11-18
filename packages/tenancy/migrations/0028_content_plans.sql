-- 0027 belongs to the CLI slice. Content initialization and plans never erase old audit rows.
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
