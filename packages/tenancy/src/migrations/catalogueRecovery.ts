export const CATALOGUE_RECOVERY_SQL = `CREATE TABLE project_io_catalogue_plans (
  operation_id TEXT PRIMARY KEY REFERENCES project_io_catalogues(operation_id),
  digest TEXT NOT NULL CHECK (length(digest) = 64),
  public_hash TEXT NOT NULL CHECK (length(public_hash) = 64),
  private_hash TEXT NOT NULL CHECK (length(private_hash) = 64),
  public_before TEXT, private_before TEXT,
  changed_brands TEXT CHECK (changed_brands IS NULL OR json_type(changed_brands) = 'array'),
  prepared_at_ms INTEGER NOT NULL
);
CREATE TABLE project_io_catalogue_index_steps (
  operation_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('public', 'private')),
  body_hash TEXT NOT NULL CHECK (length(body_hash) = 64),
  PRIMARY KEY (operation_id, step_id),
  FOREIGN KEY (operation_id, step_id) REFERENCES project_io_steps(operation_id, step_id)
);
CREATE TABLE project_io_catalogue_traces (
  operation_id TEXT NOT NULL, step_id TEXT NOT NULL, trace_key TEXT NOT NULL,
  body_hash TEXT NOT NULL CHECK (length(body_hash)=64),
  PRIMARY KEY (operation_id,step_id),
  FOREIGN KEY (operation_id,step_id) REFERENCES project_io_steps(operation_id,step_id)
);
-- Fresh decisions may proceed only when every changed distribution is disabled for this project.
CREATE VIEW project_io_catalogue_independent AS
 SELECT plan.operation_id,p.id AS project_id,plan.prepared_at_ms
 FROM project_io_catalogue_plans plan JOIN projects p WHERE plan.changed_brands IS NOT NULL AND NOT EXISTS (
   SELECT 1 FROM json_each(plan.changed_brands) changed
   WHERE NOT EXISTS (SELECT 1 FROM json_each(p.disabled_distributions) disabled WHERE disabled.value=changed.value)
 );
DROP TRIGGER project_retirement_commit;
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
 AND NOT EXISTS(SELECT 1 FROM project_io_catalogues transition WHERE transition.state<>'completed' AND ((transition.brand IS NULL AND NOT EXISTS(SELECT 1 FROM project_io_catalogue_independent plan JOIN project_resource_catalogues witness ON witness.project_id=plan.project_id WHERE plan.project_id=p.id AND plan.operation_id=transition.operation_id AND witness.checked_at_ms>=plan.prepared_at_ms)) OR EXISTS(SELECT 1 FROM project_io_catalogue_projects affected WHERE affected.operation_id=transition.operation_id AND affected.project_id=p.id) OR EXISTS(SELECT 1 FROM palette_attachments attachment WHERE attachment.project_id=p.id AND attachment.brand=transition.brand))) AND p.status = 'deleting'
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
 AND NOT EXISTS(SELECT 1 FROM projects candidate WHERE candidate.id IN (SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id) AND NOT(1=1  AND NOT EXISTS(SELECT 1 FROM project_io_operations io WHERE io.project_id=candidate.id AND io.state<>'completed') AND NOT EXISTS(SELECT 1 FROM project_io_catalogues transition WHERE transition.state<>'completed' AND ((transition.brand IS NULL AND NOT EXISTS(SELECT 1 FROM project_io_catalogue_independent plan JOIN project_resource_catalogues witness ON witness.project_id=plan.project_id WHERE plan.project_id=candidate.id AND plan.operation_id=transition.operation_id AND witness.checked_at_ms>=plan.prepared_at_ms)) OR EXISTS(SELECT 1 FROM project_io_catalogue_projects affected WHERE affected.operation_id=transition.operation_id AND affected.project_id=candidate.id) OR EXISTS(SELECT 1 FROM palette_attachments attachment WHERE attachment.project_id=candidate.id AND attachment.brand=transition.brand))))))
 ) THEN RAISE(ABORT,'Retirement authority changed') END;
END;
`;
