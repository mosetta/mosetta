CREATE INDEX IF NOT EXISTS idx_media_saved_project_sha256
  ON media_saved_resources (project_id, sha256);
