-- Root-only nondestructive retirement. The existing deleting status is terminal only with this tombstone.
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
