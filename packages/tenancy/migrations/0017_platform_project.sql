DROP TRIGGER IF EXISTS project_subdomain_immutable;
UPDATE projects SET subdomain = 'platform', namespace = 'platform' WHERE subdomain = 'cabinet';
CREATE TRIGGER project_subdomain_immutable BEFORE UPDATE OF subdomain ON projects
WHEN NEW.subdomain IS NOT OLD.subdomain
BEGIN SELECT RAISE(ABORT,'Project subdomain is immutable'); END;

CREATE TABLE platform_attachment_move AS
SELECT a.* FROM palette_attachments a JOIN tile_palettes t ON t.brand = a.brand
JOIN projects p ON t.project_id = p.id WHERE p.subdomain = 'platform' AND t.brand = '@mosetta/cabinet';
DELETE FROM palette_attachments WHERE brand = '@mosetta/cabinet' AND project_id IN (SELECT project_id FROM platform_attachment_move);
UPDATE tile_palettes SET brand = '@mosetta/platform' WHERE brand = '@mosetta/cabinet' AND project_id IN (SELECT id FROM projects WHERE subdomain = 'platform');
INSERT INTO palette_attachments(project_id,brand,attached_at,served_by)
SELECT project_id,'@mosetta/platform',attached_at,served_by FROM platform_attachment_move;
DROP TABLE platform_attachment_move;

UPDATE project_roles SET allowances = replace(allowances, '"@mosetta/cabinet.operate"', '"@mosetta/platform.operate"')
WHERE project_id IN (SELECT id FROM projects WHERE subdomain = 'platform') AND instr(allowances, '"@mosetta/cabinet.operate"');
UPDATE identity_grants SET ceiling = (
  SELECT json_group_array(json(CASE WHEN json_extract(item.value, '$.permission') = '@mosetta/cabinet.operate'
    AND json_extract(item.value, '$.projectId') = (SELECT id FROM projects WHERE subdomain = 'platform')
    THEN json_set(item.value, '$.permission', '@mosetta/platform.operate') ELSE item.value END))
  FROM json_each(ceiling) item
)
WHERE revoked_at IS NULL AND json_valid(ceiling) AND instr(ceiling, '"@mosetta/cabinet.operate"');

UPDATE project_content_entities AS e
SET palette_origin_json = json_object('palette', '@mosetta/editor', 'version',
  CASE WHEN json_extract(v.roots_entry_json,'$.root') GLOB '@mosetta/editor@*/page*'
    THEN substr(json_extract(v.roots_entry_json,'$.root'),17,instr(substr(json_extract(v.roots_entry_json,'$.root'),17),'/')-1)
    ELSE '0.0.0' END, 'entry', e.name)
FROM project_content_versions AS v
WHERE e.kind = 'pages' AND e.locked = 1 AND e.deleted = 0 AND e.palette_origin_json IS NULL
AND e.project_id = v.project_id AND e.resource_id = v.resource_id AND e.live_rev = v.rev
AND (json_extract(v.roots_entry_json,'$.root') GLOB '@mosetta/editor@*/page*'
  OR json_extract(v.roots_entry_json,'$.root') GLOB '@mosetta/cabinet@*/main*')
AND ((e.name = 'workbench' AND v.pattern = '/workbench/{...rest}')
  OR (e.name = 'workbenchEditor' AND v.pattern = '/workbench/{kind}/{name}')
  OR (e.name = 'workbenchList' AND v.pattern = '/workbench/{kind}'));
