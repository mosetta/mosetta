-- The authorization guard checks only unfinished releases, once per candidate in a batch.
CREATE INDEX project_io_catalogue_pending ON project_io_catalogues (brand, operation_id)
  WHERE state <> 'completed';
