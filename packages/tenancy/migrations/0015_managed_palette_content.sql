ALTER TABLE project_content_entities ADD COLUMN palette_origin_json TEXT CHECK (
  palette_origin_json IS NULL OR (json_valid(palette_origin_json) AND json_type(palette_origin_json) = 'object')
);

CREATE UNIQUE INDEX project_content_palette_origin
ON project_content_entities (
  project_id, kind, json_extract(palette_origin_json, '$.palette'), json_extract(palette_origin_json, '$.entry')
) WHERE palette_origin_json IS NOT NULL AND deleted = 0 AND locked = 1;
