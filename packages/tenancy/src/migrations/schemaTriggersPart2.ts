export const SCHEMA_TRIGGERS_PART_2 = `CREATE TRIGGER project_retirement_commit AFTER INSERT ON project_retirements BEGIN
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
 AND NOT EXISTS(SELECT 1 FROM project_creations creation WHERE creation.state<>'completed' AND (creation.project_id IN (SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id) OR creation.template_project_id IN (SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id)))
 AND NOT EXISTS(SELECT 1 FROM projects candidate WHERE candidate.id IN (SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id) AND NOT(1=1  AND NOT EXISTS(SELECT 1 FROM project_io_operations io WHERE io.project_id=candidate.id AND io.state<>'completed') AND NOT EXISTS(SELECT 1 FROM project_io_catalogues transition WHERE transition.state<>'completed' AND (transition.brand IS NULL OR EXISTS(SELECT 1 FROM project_io_catalogue_projects affected WHERE affected.operation_id=transition.operation_id AND affected.project_id=candidate.id) OR EXISTS(SELECT 1 FROM palette_attachments attachment WHERE attachment.project_id=candidate.id AND attachment.brand=transition.brand))))))
 ) THEN RAISE(ABORT,'Retirement authority changed') END;
END;

CREATE TRIGGER project_retirements_immutable BEFORE UPDATE ON project_retirements BEGIN SELECT RAISE(ABORT,'Project retirement is immutable'); END;

CREATE TRIGGER project_retirements_retained BEFORE DELETE ON project_retirements BEGIN SELECT RAISE(ABORT,'Project retirement is retained'); END;

CREATE TRIGGER resource_catalogue_attachment_delete AFTER DELETE ON palette_attachments BEGIN
  UPDATE project_resource_catalogues SET source_generation = source_generation + 1,
    operations_hash = NULL, operations_json = NULL, checked_at_ms = NULL, expires_at_ms = NULL WHERE project_id = OLD.project_id;
END;

CREATE TRIGGER resource_catalogue_attachment_insert AFTER INSERT ON palette_attachments BEGIN
  UPDATE project_resource_catalogues SET source_generation = source_generation + 1,
    operations_hash = NULL, operations_json = NULL, checked_at_ms = NULL, expires_at_ms = NULL WHERE project_id = NEW.project_id;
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

CREATE TRIGGER resource_identity_immutable BEFORE UPDATE OF project_id, resource_id, kind, incarnation ON resource_ownership BEGIN
  SELECT RAISE(ABORT, 'resource identity is immutable');
END;

CREATE TRIGGER resource_ownership_transition BEFORE UPDATE OF lookup_key, scope_id, access_version, state ON resource_ownership
WHEN (NEW.lookup_key IS NOT OLD.lookup_key OR NEW.scope_id IS NOT OLD.scope_id
  OR NEW.access_version IS NOT OLD.access_version OR NEW.state IS NOT OLD.state)
  AND NOT (
    OLD.state = 'live'
    AND NEW.access_version = OLD.access_version + 1
    AND (
      (OLD.kind IN ('pages', 'prefabs') AND EXISTS (
        SELECT 1 FROM project_content_entities e
        WHERE e.project_id = OLD.project_id AND e.resource_id = OLD.resource_id AND e.kind = OLD.kind
          AND ((NEW.state = 'live' AND NEW.scope_id IS NOT NULL AND e.deleted = 0 AND NEW.lookup_key = e.kind || '/' || e.name)
            OR (NEW.state = 'tombstone' AND NEW.scope_id IS NULL AND NEW.lookup_key = OLD.lookup_key AND e.deleted = 1))
      ))
      OR (OLD.kind IN ('project-notes', 'project-resource', 'project-journal')
        AND NEW.lookup_key = OLD.lookup_key
        AND ((NEW.state = 'live' AND NEW.scope_id IS NOT NULL)
          OR (NEW.state = 'tombstone' AND NEW.scope_id IS NULL)))
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'invalid resource ownership transition');
END;

CREATE TRIGGER root_source_deployment_identity BEFORE UPDATE OF deployment_id ON root_source_deployments
BEGIN SELECT RAISE(ABORT,'Root source deployment identity is immutable'); END;

CREATE TRIGGER root_source_deployment_retention BEFORE DELETE ON root_source_deployments
BEGIN SELECT RAISE(ABORT,'Root source deployment history cannot be deleted'); END;

CREATE TRIGGER root_source_deployment_revision BEFORE UPDATE OF revision ON root_source_deployments
WHEN NEW.revision <= OLD.revision BEGIN SELECT RAISE(ABORT,'Root source revision must increase'); END;

CREATE TRIGGER root_source_deployment_toggle AFTER UPDATE OF enabled ON root_source_deployments
WHEN NEW.enabled IS NOT OLD.enabled AND NEW.revision = OLD.revision BEGIN
  UPDATE root_source_deployments SET revision = revision + 1 WHERE deployment_id = NEW.deployment_id;
END;

CREATE TRIGGER root_source_pin_delete AFTER DELETE ON root_source_pins BEGIN
  UPDATE root_source_deployments SET revision = revision + 1 WHERE deployment_id = OLD.deployment_id;
END;

CREATE TRIGGER root_source_pin_insert AFTER INSERT ON root_source_pins BEGIN
  UPDATE root_source_deployments SET revision = revision + 1 WHERE deployment_id = NEW.deployment_id;
END;

CREATE TRIGGER root_source_pin_update AFTER UPDATE ON root_source_pins BEGIN
  UPDATE root_source_deployments SET revision = revision + 1 WHERE deployment_id IN (OLD.deployment_id, NEW.deployment_id);
END;

CREATE TRIGGER scope_access_delete AFTER DELETE ON project_scopes BEGIN
  UPDATE project_access_versions SET revision = revision + 1, write_nonce = NULL WHERE project_id = OLD.project_id;
END;

CREATE TRIGGER scope_access_insert AFTER INSERT ON project_scopes BEGIN
  UPDATE project_access_versions SET revision = revision + 1, write_nonce = NULL WHERE project_id = NEW.project_id;
END;

CREATE TRIGGER scope_access_update AFTER UPDATE ON project_scopes BEGIN
  UPDATE project_access_versions SET revision = revision + 1, write_nonce = NULL WHERE project_id = NEW.project_id;
END;

CREATE TRIGGER service_technical_identity BEFORE UPDATE OF proof_digest,consumer_project_id,consumer_source_key,consumer_generation,publisher_project_id,publisher_source_key,publisher_generation,consumer_origin,publisher_origin,brand,version,grant_json,expires_at_ms ON service_technical_attempts
 BEGIN SELECT RAISE(ABORT,'Technical intent is immutable'); END;

CREATE TRIGGER service_technical_publisher_terminal BEFORE UPDATE OF publisher_state ON service_technical_attempts
 WHEN NEW.publisher_state<>OLD.publisher_state AND NOT(
 (OLD.publisher_state='none' AND NEW.publisher_state='claimed') OR
 (OLD.publisher_state='claimed' AND NEW.publisher_state IN('completed','uncertain')))
 BEGIN SELECT RAISE(ABORT,'Technical publisher claim cannot restart'); END;

CREATE TRIGGER service_technical_retained BEFORE DELETE ON service_technical_attempts
 BEGIN SELECT RAISE(ABORT,'Technical intent history is retained'); END;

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

CREATE TRIGGER service_technical_terminal BEFORE UPDATE OF state ON service_technical_attempts
 WHEN OLD.state<>'active' AND NEW.state<>OLD.state BEGIN SELECT RAISE(ABORT,'Technical intent cannot restart'); END;

-- Baseline origin-based trust policy.
INSERT OR IGNORE INTO root_source_deployments (deployment_id, revision, enabled)
VALUES ('origin-policy-v1', 1, 1);

INSERT OR IGNORE INTO root_source_pins (deployment_id, slot, pin_id, module_id, path, provider, integrity, source_url, enabled)
VALUES
  ('origin-policy-v1', 'content',  '0000000000000000000000000000000000000000000000000000000000000001', 'origin:content',  'modules/origin/content.js',  NULL, 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'https://origin-policy.invalid/content',  1),
  ('origin-policy-v1', 'personal', '0000000000000000000000000000000000000000000000000000000000000002', 'origin:personal', 'modules/origin/personal.js', NULL, 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'https://origin-policy.invalid/personal', 1),
  ('origin-policy-v1', 'platform', '0000000000000000000000000000000000000000000000000000000000000003', 'origin:platform', 'modules/origin/platform.js', NULL, 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'https://origin-policy.invalid/platform', 1);
`;
