-- Root-only project operations. No credential, arbitrary application SQL or secret payload is stored.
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
CREATE INDEX project_io_project_state ON project_io_operations(project_id,state,target_name);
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
CREATE TRIGGER project_io_operation_identity BEFORE UPDATE OF
  nonce,capability_hash,project_id,target_name,permission,source_key,source_generation,provider_generation,
  payload_digest,credential_key,original_proof,source_policy,credential_end_ms,created_at_ms
ON project_io_operations BEGIN SELECT RAISE(ABORT,'project I/O identity is immutable'); END;
CREATE TRIGGER project_io_step_identity BEFORE UPDATE OF nonce,request_digest,started_at_ms
ON project_io_steps BEGIN SELECT RAISE(ABORT,'project I/O step is immutable'); END;

-- A pending permission-defining publish blocks every attached consumer, not only its publisher.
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
CREATE INDEX project_io_catalogue_project ON project_io_catalogue_projects(project_id,operation_id);
CREATE TABLE project_io_assert(required INTEGER NOT NULL);
-- No consumer can enter/leave an unsettled publish's affected set.
CREATE TRIGGER project_io_attachment_insert BEFORE INSERT ON palette_attachments
WHEN EXISTS(SELECT 1 FROM project_io_catalogues t WHERE t.brand=NEW.brand AND t.state<>'completed')
BEGIN SELECT RAISE(ABORT,'palette publication pending'); END;
CREATE TRIGGER project_io_attachment_delete BEFORE DELETE ON palette_attachments
WHEN EXISTS(SELECT 1 FROM project_io_catalogues t WHERE t.brand=OLD.brand AND t.state<>'completed')
BEGIN SELECT RAISE(ABORT,'palette publication pending'); END;
CREATE TRIGGER project_io_attachment_update BEFORE UPDATE ON palette_attachments
WHEN EXISTS(SELECT 1 FROM project_io_catalogues t WHERE t.brand IN(OLD.brand,NEW.brand) AND t.state<>'completed')
BEGIN SELECT RAISE(ABORT,'palette publication pending'); END;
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
);
CREATE TRIGGER project_io_palette_ensure AFTER INSERT ON project_io_palette_ensures BEGIN
  INSERT INTO tile_palettes(brand,project_id,created_at) VALUES(NEW.brand,NEW.project_id,NEW.created_at_ms)
    ON CONFLICT(brand) DO NOTHING;
  INSERT INTO project_io_assert(required) SELECT NULL WHERE NOT EXISTS(SELECT 1 FROM tile_palettes WHERE brand=NEW.brand AND project_id=NEW.project_id);
  INSERT INTO palette_attachments(project_id,brand,attached_at) VALUES(NEW.project_id,NEW.brand,NEW.created_at_ms)
    ON CONFLICT(project_id,brand) DO NOTHING;
  UPDATE project_io_palette_ensures SET next_generation=(SELECT source_generation FROM project_resource_catalogues WHERE project_id=NEW.project_id)
    WHERE operation_id=NEW.operation_id;
  INSERT INTO project_io_assert(required) SELECT NULL WHERE NOT EXISTS(SELECT 1 FROM project_io_palette_ensures WHERE operation_id=NEW.operation_id
    AND next_generation IN(previous_generation,previous_generation+1));
END;

CREATE TABLE project_io_configuration_steps (
  operation_id TEXT NOT NULL REFERENCES project_io_operations(operation_id),
  step_id TEXT NOT NULL,
  previous_generation INTEGER NOT NULL,
  next_generation INTEGER NOT NULL,
  PRIMARY KEY(operation_id,step_id),
  CHECK(next_generation IN(previous_generation,previous_generation+1))
);
CREATE TRIGGER project_io_operations_retained BEFORE DELETE ON project_io_operations BEGIN SELECT RAISE(ABORT,'Project I/O history is retained'); END;
CREATE TRIGGER project_io_steps_retained BEFORE DELETE ON project_io_steps BEGIN SELECT RAISE(ABORT,'Project I/O history is retained'); END;
CREATE TRIGGER project_io_catalogues_retained BEFORE DELETE ON project_io_catalogues BEGIN SELECT RAISE(ABORT,'Project I/O history is retained'); END;
CREATE TRIGGER project_io_catalogue_projects_retained BEFORE DELETE ON project_io_catalogue_projects BEGIN SELECT RAISE(ABORT,'Project I/O history is retained'); END;
CREATE TRIGGER project_io_palette_ensures_retained BEFORE DELETE ON project_io_palette_ensures BEGIN SELECT RAISE(ABORT,'Project I/O history is retained'); END;
CREATE TRIGGER project_io_configuration_steps_retained BEFORE DELETE ON project_io_configuration_steps BEGIN SELECT RAISE(ABORT,'Project I/O history is retained'); END;
