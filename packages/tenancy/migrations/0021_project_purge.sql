DROP TRIGGER project_retired_no_restore;
CREATE TRIGGER project_retired_no_restore BEFORE UPDATE OF status ON projects
WHEN EXISTS(SELECT 1 FROM project_retirements WHERE project_id=OLD.id)
 AND NOT ((OLD.status='active' AND NEW.status='deleting')
       OR (OLD.status='deleting' AND NEW.status='deleted'))
BEGIN SELECT RAISE(ABORT,'Retired project cannot be restored'); END;
