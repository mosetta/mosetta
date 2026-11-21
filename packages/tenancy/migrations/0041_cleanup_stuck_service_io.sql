-- Close orphaned active default-service I/O operations that completed without unconfirmed steps
-- prior to connectDefaults deduplication and clean finish handling.
UPDATE project_io_operations
SET state = 'completed'
WHERE state = 'active'
  AND target_name = 'services'
  AND permission = 'services.defaults'
  AND NOT EXISTS (
    SELECT 1 FROM project_io_steps s
    WHERE s.operation_id = project_io_operations.operation_id
      AND s.state <> 'confirmed'
  );
