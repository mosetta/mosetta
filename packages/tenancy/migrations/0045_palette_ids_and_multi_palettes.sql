-- Stable palette GUIDs and multiple palettes with distinct brands per project.
ALTER TABLE tile_palettes ADD COLUMN id TEXT;
UPDATE tile_palettes SET id = 'pal_' || brand WHERE id IS NULL;
CREATE UNIQUE INDEX tile_palettes_id ON tile_palettes(id);

ALTER TABLE project_io_palette_ensures ADD COLUMN palette_id TEXT;

DROP TRIGGER project_io_palette_ensure;
CREATE TRIGGER project_io_palette_ensure AFTER INSERT ON project_io_palette_ensures BEGIN
  INSERT INTO project_io_assert(required) SELECT NULL WHERE EXISTS(
    SELECT 1 FROM projects other WHERE other.id <> NEW.project_id AND COALESCE(other.namespace, other.subdomain) = NEW.brand
  );
  INSERT INTO tile_palettes(id, brand, project_id, created_at)
    VALUES(COALESCE(NEW.palette_id, 'pal_' || lower(hex(randomblob(12)))), NEW.brand, NEW.project_id, NEW.created_at_ms)
    ON CONFLICT(brand) DO NOTHING;
  INSERT INTO project_io_assert(required) SELECT NULL WHERE NOT EXISTS(
    SELECT 1 FROM tile_palettes WHERE brand = NEW.brand AND project_id = NEW.project_id
  );
  INSERT INTO palette_attachments(project_id, brand, attached_at) VALUES(NEW.project_id, NEW.brand, NEW.created_at_ms)
    ON CONFLICT(project_id, brand) DO NOTHING;
  UPDATE project_io_palette_ensures SET next_generation = (SELECT source_generation FROM project_resource_catalogues WHERE project_id = NEW.project_id)
    WHERE operation_id = NEW.operation_id;
  INSERT INTO project_io_assert(required) SELECT NULL WHERE NOT EXISTS(
    SELECT 1 FROM project_io_palette_ensures WHERE operation_id = NEW.operation_id
      AND next_generation IN (previous_generation, previous_generation + 1)
  );
END;
