import type { IMigration } from './types';

export const PROVISIONING_AND_IO_MIGRATIONS: readonly IMigration[] = [
  {
    name: '0035_project_provisioning',
    sql: `-- Existing projects stay ready. New Root creations use active + a separate serving hold.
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
`,
  },
  {
    name: '0036_project_io',
    sql: `-- Root-only project operations. No credential, arbitrary application SQL or secret payload is stored.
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
`,
  },
  {
    name: '0037_project_retirements',
    sql: `-- Root-only nondestructive retirement. The existing deleting status is terminal only with this tombstone.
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
CREATE INDEX project_retirements_actor ON project_retirements(person_id,retired_at_ms);
CREATE TRIGGER project_retirements_immutable BEFORE UPDATE ON project_retirements BEGIN SELECT RAISE(ABORT,'Project retirement is immutable'); END;
CREATE TRIGGER project_retirements_retained BEFORE DELETE ON project_retirements BEGIN SELECT RAISE(ABORT,'Project retirement is retained'); END;
CREATE TRIGGER project_retired_no_restore BEFORE UPDATE OF status ON projects
WHEN EXISTS(SELECT 1 FROM project_retirements WHERE project_id=OLD.id) AND NEW.status<>'deleting'
BEGIN SELECT RAISE(ABORT,'Retired project cannot be restored'); END;
CREATE TRIGGER project_retired_no_rebind BEFORE UPDATE OF id,subdomain,namespace,storage_bucket,storage_prefix,mode,public_origin ON projects
WHEN EXISTS(SELECT 1 FROM project_retirements WHERE project_id=OLD.id)
 AND (NEW.id IS NOT OLD.id OR NEW.subdomain IS NOT OLD.subdomain OR NEW.namespace IS NOT OLD.namespace
 OR NEW.storage_bucket IS NOT OLD.storage_bucket OR NEW.storage_prefix IS NOT OLD.storage_prefix
 OR NEW.mode IS NOT OLD.mode OR NEW.public_origin IS NOT OLD.public_origin)
BEGIN SELECT RAISE(ABORT,'Retired project address and storage are retained'); END;
CREATE TRIGGER project_retired_no_delete BEFORE DELETE ON projects
WHEN EXISTS(SELECT 1 FROM project_retirements WHERE project_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'Retired project is retained'); END;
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
 AND NOT EXISTS(SELECT 1 FROM resource_ownership r WHERE r.project_id IN (SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id) AND r.active_operation_id IS NOT NULL)
 AND NOT EXISTS(SELECT 1 FROM resource_mutations m WHERE m.project_id IN (SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id) AND m.state IN ('reserved','uncertain'))
 AND NOT EXISTS(SELECT 1 FROM resource_execution e JOIN resource_mutations m ON m.operation_id=e.operation_id WHERE m.project_id IN (SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id) AND e.state IN ('owned','uncertain'))
 AND NOT EXISTS(SELECT 1 FROM resource_initializations x WHERE x.project_id IN (SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id) AND x.state='pending')
 AND NOT EXISTS(SELECT 1 FROM project_creations creation WHERE creation.state<>'completed' AND (creation.project_id IN (SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id) OR creation.template_project_id IN (SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id)))
 AND NOT EXISTS(SELECT 1 FROM projects candidate WHERE candidate.id IN (SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id) AND NOT(1=1  AND NOT EXISTS(SELECT 1 FROM project_io_operations io WHERE io.project_id=candidate.id AND io.state<>'completed') AND NOT EXISTS(SELECT 1 FROM project_io_catalogues transition WHERE transition.state<>'completed' AND (transition.brand IS NULL OR EXISTS(SELECT 1 FROM project_io_catalogue_projects affected WHERE affected.operation_id=transition.operation_id AND affected.project_id=candidate.id) OR EXISTS(SELECT 1 FROM palette_attachments attachment WHERE attachment.project_id=candidate.id AND attachment.brand=transition.brand))))))
 ) THEN RAISE(ABORT,'Retirement authority changed') END;
END;
`,
  },
];
