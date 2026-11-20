-- Origin-based trust policy (trust-by-origin operator store + module name) and cleanup of stuck ui-smoke-1120* stage creations.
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
