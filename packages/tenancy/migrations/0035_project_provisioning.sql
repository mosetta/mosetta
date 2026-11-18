-- Existing projects stay ready. New Root creations use active + a separate serving hold.
ALTER TABLE projects ADD COLUMN ready INTEGER NOT NULL DEFAULT 1 CHECK (ready IN (0,1));
-- No project FK: retained requests/tombstones must never resurrect a deleted project or cascade.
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
CREATE INDEX project_creations_by_template ON project_creations(template_project_id);
CREATE INDEX project_creations_held_by_person ON project_creations(person_id,state);
CREATE TABLE project_creation_steps (
  creation_id TEXT NOT NULL REFERENCES project_creations(id),
  step_id TEXT NOT NULL,
  nonce TEXT NOT NULL UNIQUE,
  request_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('claimed','completed')),
  result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
  PRIMARY KEY(creation_id,step_id)
);
CREATE TRIGGER project_creation_immutable BEFORE UPDATE OF id,request_id,person_id,project_id,template_project_id,request_digest,request_json,project_json,template_json,source_key,source_generation,proof_json,source_policy_json,nonce,created_at_ms ON project_creations BEGIN
 SELECT RAISE(ABORT,'Project creation intent is immutable');
END;
CREATE TRIGGER project_creation_manifest_immutable BEFORE UPDATE OF template_manifest_json,template_digest ON project_creations
WHEN OLD.template_digest IS NOT NULL BEGIN SELECT RAISE(ABORT,'Template manifest is immutable'); END;
CREATE TRIGGER project_creation_step_immutable BEFORE UPDATE OF creation_id,step_id,nonce,request_digest ON project_creation_steps BEGIN
 SELECT RAISE(ABORT,'Project creation step is immutable');
END;

CREATE TRIGGER project_creation_retained BEFORE DELETE ON project_creations BEGIN SELECT RAISE(ABORT,'Project creation receipts are retained'); END;
CREATE TRIGGER project_creation_step_retained BEFORE DELETE ON project_creation_steps BEGIN SELECT RAISE(ABORT,'Project creation steps are retained'); END;
CREATE TRIGGER project_creation_transition BEFORE UPDATE OF state ON project_creations
WHEN OLD.state <> 'running' AND NEW.state <> OLD.state BEGIN SELECT RAISE(ABORT,'Project creation cannot be restarted'); END;
CREATE TRIGGER project_creation_step_transition BEFORE UPDATE OF state ON project_creation_steps
WHEN OLD.state = 'completed' AND NEW.state <> OLD.state BEGIN SELECT RAISE(ABORT,'Project creation step cannot be replayed'); END;

-- Readiness is a one-way bootstrap latch. Pause/retirement uses status, never a new hold.
CREATE TRIGGER project_ready_monotone BEFORE UPDATE OF ready ON projects
WHEN OLD.ready=1 AND NEW.ready<>1 BEGIN SELECT RAISE(ABORT,'Project readiness cannot be reset'); END;
