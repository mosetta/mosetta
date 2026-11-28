import type { IMigration } from './types';

export const CONTENT_MANIFESTS_MIGRATIONS: readonly IMigration[] = [
  {
    name: '0043_content_manifests',
    sql: `-- Content manifest control plane: immutable blob pointers, atomic SQLite CAS, and lock-free preview leases.
CREATE TABLE project_content_heads (
  project_id TEXT PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  generation TEXT NOT NULL DEFAULT '',
  config_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config_json)),
  icon_tag TEXT,
  icon_type TEXT,
  synced_revision INTEGER NOT NULL DEFAULT 0 CHECK (synced_revision >= 0),
  manifest_etag TEXT,
  updated_at_ms INTEGER NOT NULL DEFAULT 0,
  CHECK ((icon_tag IS NULL AND icon_type IS NULL) OR (icon_tag IS NOT NULL AND icon_type IS NOT NULL AND icon_tag <> '' AND icon_type <> ''))
);

CREATE TABLE project_content_entities (
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('pages', 'prefabs')),
  name TEXT NOT NULL,
  live_rev INTEGER CHECK (live_rev IS NULL OR live_rev > 0),
  next_rev INTEGER NOT NULL DEFAULT 1 CHECK (next_rev > 0),
  locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
  type TEXT CHECK (type IS NULL OR type IN ('page', 'unit')),
  endpoint TEXT CHECK (endpoint IS NULL OR endpoint IN ('handler', 'action')),
  names_json TEXT CHECK (names_json IS NULL OR json_valid(names_json)),
  deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
  PRIMARY KEY (project_id, resource_id),
  FOREIGN KEY (project_id, resource_id) REFERENCES resource_ownership (project_id, resource_id)
);

CREATE INDEX project_content_entities_lookup ON project_content_entities (project_id, kind, name, deleted);
CREATE UNIQUE INDEX project_content_entities_active_name ON project_content_entities (project_id, kind, name) WHERE deleted = 0;

CREATE TABLE project_content_versions (
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  rev INTEGER NOT NULL CHECK (rev > 0),
  status TEXT NOT NULL CHECK (status IN ('published', 'archived')),
  blob_key TEXT NOT NULL,
  blob_sha256 TEXT NOT NULL,
  pattern TEXT,
  roots_entry_json TEXT CHECK (roots_entry_json IS NULL OR json_valid(roots_entry_json)),
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (project_id, resource_id, rev),
  FOREIGN KEY (project_id, resource_id) REFERENCES project_content_entities (project_id, resource_id)
);

CREATE TABLE project_content_drafts (
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  draft_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq > 0),
  base_rev INTEGER CHECK (base_rev IS NULL OR base_rev > 0),
  blob_key TEXT NOT NULL,
  blob_sha256 TEXT NOT NULL,
  created_at TEXT,
  title TEXT,
  pattern TEXT,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (project_id, resource_id, draft_id),
  FOREIGN KEY (project_id, resource_id) REFERENCES project_content_entities (project_id, resource_id)
);

CREATE TABLE project_content_gone (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  pattern TEXT NOT NULL,
  PRIMARY KEY (project_id, pattern)
);

-- Allow lock-free direct move/delete transitions for content entities backed by project_content_entities,
-- while preserving the mutation-backed transition guard for legacy lock-managed resources.
DROP TRIGGER resource_ownership_transition;
CREATE TRIGGER resource_ownership_transition BEFORE UPDATE OF lookup_key, scope_id, access_version, state ON resource_ownership
WHEN (NEW.lookup_key IS NOT OLD.lookup_key OR NEW.scope_id IS NOT OLD.scope_id
  OR NEW.access_version IS NOT OLD.access_version OR NEW.state IS NOT OLD.state)
  AND NOT EXISTS (
    SELECT 1 FROM resource_mutations m WHERE m.operation_id = OLD.active_operation_id
      AND m.project_id = OLD.project_id AND m.resource_id = OLD.resource_id AND m.incarnation = OLD.incarnation
      AND m.access_version = OLD.access_version
      AND ((m.state = 'completed' AND ((m.operation = 'move' AND NEW.state = 'live' AND NEW.access_version = OLD.access_version + 1
        AND NEW.lookup_key = json_extract(m.intent_json, '$.move.lookupKey') AND NEW.scope_id = json_extract(m.intent_json, '$.move.scopeId'))
        OR (m.operation = 'delete' AND NEW.state = 'tombstone' AND NEW.scope_id IS NULL
          AND NEW.lookup_key = OLD.lookup_key AND NEW.access_version = OLD.access_version + 1)))
        OR (m.state = 'cancelled' AND m.operation = 'save' AND NEW.state = 'tombstone' AND NEW.scope_id IS NULL
          AND NEW.lookup_key = OLD.lookup_key AND NEW.access_version = OLD.access_version + 1
          AND EXISTS (SELECT 1 FROM resource_initializations x WHERE x.project_id = m.project_id AND x.resource_id = m.resource_id
            AND x.operation_id = m.operation_id AND x.state = 'aborted')))
  )
  AND NOT (
    OLD.active_operation_id IS NULL AND NEW.active_operation_id IS NULL
    AND OLD.state = 'live' AND OLD.kind IN ('pages', 'prefabs')
    AND NEW.access_version = OLD.access_version + 1
    AND EXISTS (
      SELECT 1 FROM project_content_entities e
      WHERE e.project_id = OLD.project_id AND e.resource_id = OLD.resource_id AND e.kind = OLD.kind
        AND ((NEW.state = 'live' AND NEW.scope_id IS NOT NULL AND e.deleted = 0 AND NEW.lookup_key = e.kind || '/' || e.name)
          OR (NEW.state = 'tombstone' AND NEW.scope_id IS NULL AND NEW.lookup_key = OLD.lookup_key AND e.deleted = 1))
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'resource ownership requires a completing mutation');
END;

-- Decouple media_preview_leases from resource_mutations so preview sharing never locks a page.
CREATE TABLE media_preview_leases_v2 (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  operation_id TEXT,
  preview_token TEXT NOT NULL,
  assets_json TEXT NOT NULL CHECK (json_valid(assets_json)),
  expires_at_ms INTEGER NOT NULL
);
INSERT INTO media_preview_leases_v2 (id, project_id, operation_id, preview_token, assets_json, expires_at_ms)
  SELECT id, project_id, operation_id, preview_token, assets_json, expires_at_ms FROM media_preview_leases;
DROP TABLE media_preview_leases;
ALTER TABLE media_preview_leases_v2 RENAME TO media_preview_leases;
CREATE TRIGGER media_preview_lease_immutable BEFORE UPDATE ON media_preview_leases BEGIN
  SELECT RAISE(ABORT, 'media preview lease is immutable');
END;
`,
  },
];
