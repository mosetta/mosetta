import type { IMigration } from './types';

export const SERVICE_IO_AND_CLEANUPS_MIGRATIONS: readonly IMigration[] = [
  {
    name: '0038_service_technical_io',
    sql: `-- Root-only technical HMAC intents. These are never human sessions/grants.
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
CREATE INDEX service_technical_consumer ON service_technical_attempts(consumer_project_id,state);
CREATE INDEX service_technical_publisher ON service_technical_attempts(publisher_project_id,state);
CREATE UNIQUE INDEX service_technical_pending_pair ON service_technical_attempts(consumer_origin,publisher_origin,brand) WHERE state<>'completed';
CREATE TRIGGER service_technical_identity BEFORE UPDATE OF proof_digest,consumer_project_id,consumer_source_key,consumer_generation,publisher_project_id,publisher_source_key,publisher_generation,consumer_origin,publisher_origin,brand,version,grant_json,expires_at_ms ON service_technical_attempts
 BEGIN SELECT RAISE(ABORT,'Technical intent is immutable'); END;
CREATE TRIGGER service_technical_retained BEFORE DELETE ON service_technical_attempts
 BEGIN SELECT RAISE(ABORT,'Technical intent history is retained'); END;
CREATE TRIGGER service_technical_terminal BEFORE UPDATE OF state ON service_technical_attempts
 WHEN OLD.state<>'active' AND NEW.state<>OLD.state BEGIN SELECT RAISE(ABORT,'Technical intent cannot restart'); END;
CREATE TRIGGER service_technical_publisher_terminal BEFORE UPDATE OF publisher_state ON service_technical_attempts
 WHEN NEW.publisher_state<>OLD.publisher_state AND NOT(
 (OLD.publisher_state='none' AND NEW.publisher_state='claimed') OR
 (OLD.publisher_state='claimed' AND NEW.publisher_state IN('completed','uncertain')))
 BEGIN SELECT RAISE(ABORT,'Technical publisher claim cannot restart'); END;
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
`,
  },
  {
    name: '0039_media_storage_bindings',
    sql: `-- Root-managed physical media storage is a lifetime project fact, not a catalogue epoch.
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
CREATE TRIGGER media_storage_binding_immutable BEFORE UPDATE ON project_media_storage_bindings BEGIN
 SELECT RAISE(ABORT,'Media physical binding cannot change');
END;
CREATE TRIGGER media_storage_binding_retained BEFORE DELETE ON project_media_storage_bindings BEGIN
 SELECT RAISE(ABORT,'Media physical binding is retained');
END;
CREATE TRIGGER media_ticket_known_storage BEFORE INSERT ON media_upload_tickets
 WHEN NOT EXISTS(SELECT 1 FROM project_media_storage_bindings b WHERE b.project_id=NEW.project_id) BEGIN
 SELECT RAISE(ABORT,'Media requires a known physical binding');
END;
`,
  },
  {
    name: '0040_origin_source_policy',
    sql: `-- Origin-based trust policy (trust-by-origin operator store + module name) and cleanup of stuck ui-smoke-1120* stage creations.
INSERT OR IGNORE INTO root_source_deployments (deployment_id, revision, enabled)
VALUES ('origin-policy-v1', 1, 1);

INSERT OR IGNORE INTO root_source_pins (deployment_id, slot, pin_id, module_id, path, provider, integrity, source_url, enabled)
VALUES
  ('origin-policy-v1', 'content',  '0000000000000000000000000000000000000000000000000000000000000001', 'origin:content',  'modules/origin/content.js',  NULL, 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'https://origin-policy.invalid/content',  1),
  ('origin-policy-v1', 'personal', '0000000000000000000000000000000000000000000000000000000000000002', 'origin:personal', 'modules/origin/personal.js', NULL, 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'https://origin-policy.invalid/personal', 1),
  ('origin-policy-v1', 'platform', '0000000000000000000000000000000000000000000000000000000000000003', 'origin:platform', 'modules/origin/platform.js', NULL, 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'https://origin-policy.invalid/platform', 1);

DROP TRIGGER IF EXISTS project_creation_step_retained;
DROP TRIGGER IF EXISTS project_creation_retained;
DELETE FROM project_creation_steps
WHERE creation_id IN (
  SELECT id FROM project_creations
  WHERE state <> 'completed' AND json_extract(project_json, '$.subdomain') LIKE 'ui-smoke-1120%'
);
DELETE FROM project_creations
WHERE state <> 'completed' AND json_extract(project_json, '$.subdomain') LIKE 'ui-smoke-1120%';
CREATE TRIGGER project_creation_retained BEFORE DELETE ON project_creations BEGIN SELECT RAISE(ABORT,'Project creation receipts are retained'); END;
CREATE TRIGGER project_creation_step_retained BEFORE DELETE ON project_creation_steps BEGIN SELECT RAISE(ABORT,'Project creation steps are retained'); END;

UPDATE projects SET status = 'deleted'
WHERE ready = 0 AND subdomain LIKE 'ui-smoke-1120%' AND status <> 'deleted';
`,
  },
  {
    name: '0041_cleanup_stuck_service_io',
    sql: `-- Close orphaned active default-service I/O operations that completed without unconfirmed steps
-- prior to connectDefaults deduplication and clean finish handling.
UPDATE project_io_operations
SET state = 'completed'
WHERE state = 'active'
  AND target_name = 'services'
  AND permission = 'services.defaults'
  AND NOT EXISTS (
    SELECT 1 FROM project_io_steps s
    WHERE s.operation_id = project_io_operations.operation_id
      AND s.state <> 'confirmed'
  );
`,
  },
  {
    name: '0042_cleanup_stuck_ghp_mutations',
    sql: `-- Clear two stuck ghp stage content mutations left open before request-scoped catalogue
-- reuse and clock-skew tolerance fixes (no-op on environments without these operation IDs).
UPDATE resource_mutations
SET state = 'cancelled',
    result_json = '{"applied":false}',
    recovery_evidence = 'Operator migration 0042: cleared stuck mutation before clock-skew/snapshot fix'
WHERE operation_id IN (
  'b8a21c10-5a9f-49c0-95a5-398aea9397ac',
  '001744f2-792e-4b0a-8268-576f4bc77903'
)
  AND state IN ('reserved', 'uncertain');

UPDATE resource_initializations
SET state = 'aborted'
WHERE operation_id IN (
  'b8a21c10-5a9f-49c0-95a5-398aea9397ac',
  '001744f2-792e-4b0a-8268-576f4bc77903'
)
  AND state = 'pending'
  AND NOT EXISTS (
    SELECT 1 FROM media_upload_tickets t
    WHERE t.issue_operation_id = resource_initializations.operation_id
  );

UPDATE resource_ownership
SET state = 'tombstone',
    scope_id = NULL,
    access_version = access_version + 1,
    active_operation_id = NULL
WHERE active_operation_id IN (
  'b8a21c10-5a9f-49c0-95a5-398aea9397ac',
  '001744f2-792e-4b0a-8268-576f4bc77903'
)
  AND EXISTS (
    SELECT 1 FROM resource_mutations m
    WHERE m.operation_id = resource_ownership.active_operation_id
      AND m.state = 'cancelled'
      AND m.operation = 'save'
  )
  AND EXISTS (
    SELECT 1 FROM resource_initializations x
    WHERE x.project_id = resource_ownership.project_id
      AND x.resource_id = resource_ownership.resource_id
      AND x.operation_id = resource_ownership.active_operation_id
      AND x.state = 'aborted'
  );

UPDATE resource_ownership
SET active_operation_id = NULL
WHERE active_operation_id IN (
  'b8a21c10-5a9f-49c0-95a5-398aea9397ac',
  '001744f2-792e-4b0a-8268-576f4bc77903'
);

DELETE FROM resource_projection_locks
WHERE operation_id IN (
  'b8a21c10-5a9f-49c0-95a5-398aea9397ac',
  '001744f2-792e-4b0a-8268-576f4bc77903'
);

DELETE FROM resource_lookup_locks
WHERE operation_id IN (
  'b8a21c10-5a9f-49c0-95a5-398aea9397ac',
  '001744f2-792e-4b0a-8268-576f4bc77903'
);

UPDATE resource_execution
SET state = 'finished'
WHERE operation_id IN (
  'b8a21c10-5a9f-49c0-95a5-398aea9397ac',
  '001744f2-792e-4b0a-8268-576f4bc77903'
)
  AND state <> 'finished';
`,
  },
];
