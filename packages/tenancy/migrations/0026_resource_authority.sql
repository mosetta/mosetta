-- Authoritative known operations. External catalogues are inputs, never a second SQL authority.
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
