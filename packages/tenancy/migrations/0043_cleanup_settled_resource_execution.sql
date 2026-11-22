-- Close orphaned resource_execution rows left in 'uncertain' after their parent mutation
-- was already settled ('completed' or 'cancelled') by recover()/abortBeforeWrites().
UPDATE resource_execution
SET state = 'finished'
WHERE state <> 'finished'
  AND EXISTS (
    SELECT 1 FROM resource_mutations m
    WHERE m.operation_id = resource_execution.operation_id
      AND m.state IN ('completed', 'cancelled')
  );
