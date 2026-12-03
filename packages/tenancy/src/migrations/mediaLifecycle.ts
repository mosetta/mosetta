export const MEDIA_LIFECYCLE_SQL = `CREATE TABLE project_media_limits (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  max_bytes INTEGER NOT NULL CHECK (max_bytes > 0),
  max_tickets INTEGER NOT NULL CHECK (max_tickets > 0)
);

CREATE TABLE media_maintenance_runs (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  next_at_ms INTEGER NOT NULL
);

CREATE INDEX media_ticket_expiry ON media_upload_tickets(expires_at_ms, project_id);
CREATE TABLE media_maintenance_retries (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  work_id TEXT NOT NULL,
  retry_at_ms INTEGER NOT NULL,
  PRIMARY KEY (project_id, work_id)
);
CREATE INDEX media_project_ticket_expiry ON media_upload_tickets(project_id, expires_at_ms);
CREATE INDEX media_publication_pending ON media_resource_publications(project_id, resource_id) WHERE state='sealed';

CREATE TRIGGER media_ticket_project_quota BEFORE INSERT ON media_upload_tickets
WHEN (SELECT COUNT(*) FROM media_upload_tickets t WHERE t.project_id=NEW.project_id)
       >= COALESCE((SELECT max_tickets FROM project_media_limits WHERE project_id=NEW.project_id), 64)
  OR NEW.size + COALESCE((SELECT SUM(s.size) FROM media_saved_resources s WHERE s.project_id=NEW.project_id), 0)
       + COALESCE((SELECT SUM(t.size) FROM media_upload_tickets t WHERE t.project_id=NEW.project_id
           AND NOT EXISTS (SELECT 1 FROM media_saved_resources s WHERE s.project_id=t.project_id AND s.resource_id=t.resource_id)), 0)
       > COALESCE((SELECT max_bytes FROM project_media_limits WHERE project_id=NEW.project_id), 1073741824)
BEGIN
  SELECT RAISE(ABORT, 'media_project_quota');
END;
`;
