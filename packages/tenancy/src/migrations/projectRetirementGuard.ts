export const PROJECT_RETIREMENT_GUARD_SQL = `DROP TRIGGER project_retirement_commit;
CREATE TRIGGER project_retirement_commit AFTER INSERT ON project_retirements BEGIN
 UPDATE projects SET status='deleting' WHERE id=NEW.project_id AND status='active' AND ready=1;
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'Retirement requires an active ready project') END;
 -- Keep each predicate out of the parent expression tree when SQLite compiles the INSERT and its triggers.
 SELECT CASE WHEN NOT EXISTS (
  WITH RECURSIVE
  input(authority) AS (SELECT NEW.authority_json),
  clock(now_ms) AS (SELECT (CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))),
  chain AS (
    SELECT g.*, 0 AS depth, json_array(g.id) AS visited FROM identity_grants g, input i
      WHERE g.id = json_extract(i.authority, '$.proof.grantId')
    UNION ALL
    SELECT parent.*, child.depth + 1, json_insert(child.visited, '$[#]', parent.id)
    FROM identity_grants parent JOIN chain child ON parent.id = child.parent_id
    WHERE child.depth < 8 AND NOT EXISTS (SELECT 1 FROM json_each(child.visited) WHERE value = parent.id)
  ),
  current_authority AS MATERIALIZED (
    SELECT 1 FROM input i, clock t JOIN projects p ON p.id=NEW.project_id
    JOIN project_resource_catalogues c ON c.project_id=p.id JOIN project_access_versions v ON v.project_id=p.id
    JOIN identity_sessions s ON s.id=json_extract(i.authority,'$.proof.sessionId')
    WHERE p.ready=1 AND p.mode='shared' AND p.status='deleting'
    AND p.subdomain=NEW.subdomain AND COALESCE(p.namespace,p.subdomain)=NEW.namespace
    AND p.storage_bucket IS json_extract(NEW.descriptor_json,'$.storage.bucket')
    AND p.storage_prefix=json_extract(NEW.descriptor_json,'$.storage.prefix')
    AND json_extract(i.authority,'$.sourcePolicy.slot')='platform'
    AND EXISTS(SELECT 1 FROM identities human WHERE human.user_id=NEW.person_id AND human.subject IS NOT NULL)
    AND EXISTS (
      SELECT 1 FROM root_source_deployments d JOIN root_source_pins pin ON pin.deployment_id=d.deployment_id
      WHERE d.deployment_id=json_extract(i.authority,'$.sourcePolicy.deploymentId')
      AND d.revision=json_extract(i.authority,'$.sourcePolicy.revision') AND d.enabled=1
      AND pin.slot=json_extract(i.authority,'$.sourcePolicy.slot')
      AND pin.pin_id=json_extract(i.authority,'$.sourcePolicy.pinId') AND pin.enabled=1
    )
    AND c.source_key=json_extract(i.authority,'$.catalogue.sourceKey')
    AND c.source_generation=json_extract(i.authority,'$.catalogue.sourceGeneration')+1
    AND c.revision=json_extract(i.authority,'$.catalogue.revision')
    AND c.operations_hash IS NULL AND c.operations_json IS NULL
    AND v.revision=json_extract(i.authority,'$.accessRevision')
    AND json_extract(i.authority,'$.checkedAtMs') <= t.now_ms
    AND json_extract(i.authority,'$.sourceDeadlineMs') > t.now_ms
    AND (json_extract(i.authority,'$.cacheable')=0 OR json_extract(i.authority,'$.decisionDeadlineMs') > t.now_ms)
    AND json_extract(i.authority,'$.proof.expiresAt') * 1000 > t.now_ms
    AND s.person_id=json_extract(i.authority,'$.proof.personId') AND s.revoked_at IS NULL
    AND s.created_at <= json_extract(i.authority,'$.proof.issuedAt') AND s.expires_at * 1000 > t.now_ms
    AND s.expires_at >= json_extract(i.authority,'$.proof.expiresAt')
  ),
  credential_family AS MATERIALIZED (
    SELECT 1 FROM input i, clock t JOIN identity_sessions s ON s.id=json_extract(i.authority,'$.proof.sessionId')
    WHERE (json_extract(i.authority,'$.proof.kind')='session' AND s.kind='session' AND s.grant_id IS NULL)
    OR (json_extract(i.authority,'$.proof.kind') IN ('program','delegated')
      AND (json_extract(i.authority,'$.proof.kind')<>'program' OR (s.kind='program' AND s.grant_id=json_extract(i.authority,'$.proof.grantId')))
      AND EXISTS (SELECT 1 FROM chain g WHERE g.depth=0 AND g.kind=json_extract(i.authority,'$.proof.kind')
        AND g.audience=json_extract(i.authority,'$.proof.audience') AND g.parent_token_id IS json_extract(i.authority,'$.proof.parentTokenId'))
      AND NOT EXISTS (SELECT 1 FROM chain g WHERE g.person_id<>s.person_id OR g.session_id<>s.id OR g.revoked_at IS NOT NULL
        OR g.expires_at * 1000 <= t.now_ms OR g.expires_at < json_extract(i.authority,'$.proof.expiresAt')
        OR g.issued_at > json_extract(i.authority,'$.proof.issuedAt') OR g.expires_at > s.expires_at)
      AND EXISTS (SELECT 1 FROM chain root WHERE root.parent_id IS NULL
        AND ((s.kind='program' AND root.kind='program' AND root.id=s.grant_id) OR (s.kind='session' AND root.kind='delegated'))))
  ),
  consumers(project_id) AS MATERIALIZED (
    SELECT NEW.project_id UNION SELECT candidate.id FROM projects candidate JOIN palette_attachments attachment ON attachment.project_id=candidate.id
    JOIN tile_palettes own ON own.brand=attachment.brand WHERE own.project_id=NEW.project_id
  ),
  busy_projects AS MATERIALIZED (
    SELECT 1 FROM project_creations creation WHERE creation.state<>'completed'
      AND (creation.project_id IN consumers OR creation.template_project_id IN consumers)
    UNION ALL
    SELECT 1 FROM project_io_operations io WHERE io.state<>'completed' AND io.project_id IN consumers
    UNION ALL
    SELECT 1 FROM project_io_catalogues transition, consumers affected WHERE transition.state<>'completed'
      AND ((transition.brand IS NULL AND NOT EXISTS(
        SELECT 1 FROM project_io_catalogue_independent plan JOIN project_resource_catalogues witness ON witness.project_id=plan.project_id
        WHERE plan.project_id=affected.project_id AND plan.operation_id=transition.operation_id AND witness.checked_at_ms>=plan.prepared_at_ms
      )) OR EXISTS (
        SELECT 1 FROM project_io_catalogue_projects plan WHERE plan.operation_id=transition.operation_id AND plan.project_id=affected.project_id
      ) OR EXISTS (
        SELECT 1 FROM palette_attachments attachment WHERE attachment.project_id=affected.project_id AND attachment.brand=transition.brand
      ))
  )
  SELECT 1 FROM current_authority CROSS JOIN credential_family WHERE NOT EXISTS (SELECT 1 FROM busy_projects)
 ) THEN RAISE(ABORT,'Retirement authority changed') END;
END;
`;
