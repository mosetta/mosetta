CREATE INDEX project_io_palette_first_attachment
ON project_io_palette_ensures (project_id, brand, source_key, previous_generation)
WHERE next_generation = previous_generation + 1;
