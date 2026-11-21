-- Clear two stuck ghp stage content mutations left open before request-scoped catalogue
-- reuse and clock-skew tolerance fixes (no-op on environments without these operation IDs).
UPDATE resource_mutations
SET state = 'cancelled',
    result_json = '{"applied":false}',
    recovery_evidence = 'Operator migration 0042: cleared stuck mutation before clock-skew/snapshot fix'
WHERE operation_id IN (
  'b8a21c10-5a9f-49c0-95a5-398aea9397ac',
  '001744f2-792e-4b0a-8268-576f4bc77903'
)
  AND state IN ('reserved', 'uncertain');

UPDATE resource_initializations
SET state = 'aborted'
WHERE operation_id IN (
  'b8a21c10-5a9f-49c0-95a5-398aea9397ac',
  '001744f2-792e-4b0a-8268-576f4bc77903'
)
  AND state = 'pending'
  AND NOT EXISTS (
    SELECT 1 FROM media_upload_tickets t
    WHERE t.issue_operation_id = resource_initializations.operation_id
  );

UPDATE resource_ownership
SET state = 'tombstone',
    scope_id = NULL,
    access_version = access_version + 1,
    active_operation_id = NULL
WHERE active_operation_id IN (
  'b8a21c10-5a9f-49c0-95a5-398aea9397ac',
  '001744f2-792e-4b0a-8268-576f4bc77903'
)
  AND EXISTS (
    SELECT 1 FROM resource_mutations m
    WHERE m.operation_id = resource_ownership.active_operation_id
      AND m.state = 'cancelled'
      AND m.operation = 'save'
  )
  AND EXISTS (
    SELECT 1 FROM resource_initializations x
    WHERE x.project_id = resource_ownership.project_id
      AND x.resource_id = resource_ownership.resource_id
      AND x.operation_id = resource_ownership.active_operation_id
      AND x.state = 'aborted'
  );

UPDATE resource_ownership
SET active_operation_id = NULL
WHERE active_operation_id IN (
  'b8a21c10-5a9f-49c0-95a5-398aea9397ac',
  '001744f2-792e-4b0a-8268-576f4bc77903'
);

DELETE FROM resource_projection_locks
WHERE operation_id IN (
  'b8a21c10-5a9f-49c0-95a5-398aea9397ac',
  '001744f2-792e-4b0a-8268-576f4bc77903'
);

DELETE FROM resource_lookup_locks
WHERE operation_id IN (
  'b8a21c10-5a9f-49c0-95a5-398aea9397ac',
  '001744f2-792e-4b0a-8268-576f4bc77903'
);

UPDATE resource_execution
SET state = 'finished'
WHERE operation_id IN (
  'b8a21c10-5a9f-49c0-95a5-398aea9397ac',
  '001744f2-792e-4b0a-8268-576f4bc77903'
)
  AND state <> 'finished';
