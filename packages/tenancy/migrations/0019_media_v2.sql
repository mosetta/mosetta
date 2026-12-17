-- Media 2.0 metadata (natural dimensions for 0 CLS, video duration, WebP thumb key, search text)
-- and ref-index version bump to include publicUrl / Markdown references.
ALTER TABLE media_library ADD COLUMN width INTEGER CHECK (width IS NULL OR width > 0);
ALTER TABLE media_library ADD COLUMN height INTEGER CHECK (height IS NULL OR height > 0);
ALTER TABLE media_library ADD COLUMN aspect_ratio REAL CHECK (aspect_ratio IS NULL OR aspect_ratio > 0);
ALTER TABLE media_library ADD COLUMN duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0);
ALTER TABLE media_library ADD COLUMN thumb_key TEXT;
ALTER TABLE media_library ADD COLUMN search_text TEXT NOT NULL DEFAULT '';

ALTER TABLE media_blob_refs ADD COLUMN index_version INTEGER NOT NULL DEFAULT 1;

CREATE INDEX media_library_created_idx
  ON media_library(project_id, created_at DESC, resource_id DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX media_publications_url_idx
  ON media_resource_publications(project_id, public_url);

CREATE INDEX media_saved_final_key_idx
  ON media_saved_resources(project_id, final_key);
