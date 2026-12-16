-- Keep immutable storage receipts separate from author-editable project metadata.
CREATE TABLE media_library (
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  original_name TEXT,
  created_at INTEGER,
  title TEXT,
  description TEXT NOT NULL DEFAULT '',
  deleted_at INTEGER,
  PRIMARY KEY (project_id, resource_id),
  FOREIGN KEY (project_id, resource_id) REFERENCES resource_ownership(project_id, resource_id) ON DELETE CASCADE
);

CREATE INDEX media_library_gc ON media_library(project_id, deleted_at) WHERE deleted_at IS NOT NULL;

-- Blob keys are immutable. Resolve active references by joining the current manifest at query time.
CREATE TABLE media_blob_refs (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  blob_key TEXT NOT NULL,
  refs_json TEXT NOT NULL CHECK (json_valid(refs_json) AND json_type(refs_json) = 'array'),
  PRIMARY KEY (project_id, blob_key)
);

DROP TRIGGER resource_ownership_transition;
CREATE TRIGGER resource_ownership_transition BEFORE UPDATE OF lookup_key, scope_id, access_version, state ON resource_ownership
WHEN (NEW.lookup_key IS NOT OLD.lookup_key OR NEW.scope_id IS NOT OLD.scope_id
  OR NEW.access_version IS NOT OLD.access_version OR NEW.state IS NOT OLD.state)
  AND NOT (
    OLD.state = 'live'
    AND NEW.access_version = OLD.access_version + 1
    AND (
      (OLD.kind IN ('pages', 'prefabs') AND EXISTS (
        SELECT 1 FROM project_content_entities e
        WHERE e.project_id = OLD.project_id AND e.resource_id = OLD.resource_id AND e.kind = OLD.kind
          AND ((NEW.state = 'live' AND NEW.scope_id IS NOT NULL AND e.deleted = 0 AND NEW.lookup_key = e.kind || '/' || e.name)
            OR (NEW.state = 'tombstone' AND NEW.scope_id IS NULL AND NEW.lookup_key = OLD.lookup_key AND e.deleted = 1))
      ))
      OR (OLD.kind = 'media' AND NEW.state = 'tombstone' AND NEW.scope_id IS NULL AND NEW.lookup_key = OLD.lookup_key
        AND EXISTS (SELECT 1 FROM media_library m WHERE m.project_id=OLD.project_id AND m.resource_id=OLD.resource_id AND m.deleted_at IS NOT NULL))
      OR (OLD.kind IN ('project-notes', 'project-resource', 'project-journal')
        AND NEW.lookup_key = OLD.lookup_key
        AND ((NEW.state = 'live' AND NEW.scope_id IS NOT NULL)
          OR (NEW.state = 'tombstone' AND NEW.scope_id IS NULL)))
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'invalid resource ownership transition');
END;

-- Fence the inverse race: a stale draft save or publish cannot reintroduce a deleted reference.
CREATE TRIGGER media_refs_draft_insert BEFORE INSERT ON project_content_drafts
WHEN EXISTS (
  SELECT 1 FROM media_blob_refs b, json_each(b.refs_json) j
  JOIN media_library m ON m.project_id=b.project_id AND m.resource_id=json_extract(j.value,'$.resourceId')
  WHERE b.project_id=NEW.project_id AND b.blob_key=NEW.blob_key AND m.deleted_at IS NOT NULL
)
BEGIN
  SELECT RAISE(ABORT, 'media reference deleted');
END;

CREATE TRIGGER media_refs_draft_update BEFORE UPDATE OF blob_key ON project_content_drafts
WHEN EXISTS (
  SELECT 1 FROM media_blob_refs b, json_each(b.refs_json) j
  JOIN media_library m ON m.project_id=b.project_id AND m.resource_id=json_extract(j.value,'$.resourceId')
  WHERE b.project_id=NEW.project_id AND b.blob_key=NEW.blob_key AND m.deleted_at IS NOT NULL
)
BEGIN
  SELECT RAISE(ABORT, 'media reference deleted');
END;

CREATE TRIGGER media_refs_version_insert BEFORE INSERT ON project_content_versions
WHEN NEW.status='published' AND EXISTS (
  SELECT 1 FROM media_blob_refs b, json_each(b.refs_json) j
  JOIN media_library m ON m.project_id=b.project_id AND m.resource_id=json_extract(j.value,'$.resourceId')
  WHERE b.project_id=NEW.project_id AND b.blob_key=NEW.blob_key AND m.deleted_at IS NOT NULL
)
BEGIN
  SELECT RAISE(ABORT, 'media reference deleted');
END;
