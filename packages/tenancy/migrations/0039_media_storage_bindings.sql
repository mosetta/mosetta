-- Root-managed physical media storage is a lifetime project fact, not a catalogue epoch.
CREATE TABLE project_media_storage_bindings (
 project_id TEXT PRIMARY KEY REFERENCES projects(id),
 binding_id TEXT NOT NULL UNIQUE,
 profile_id TEXT NOT NULL,
 physical_fingerprint TEXT NOT NULL CHECK(length(physical_fingerprint)=64),
 endpoint TEXT NOT NULL,
 private_bucket TEXT NOT NULL,
 private_prefix TEXT NOT NULL CHECK(private_prefix<>''),
 public_bucket TEXT NOT NULL,
 public_prefix TEXT NOT NULL CHECK(public_prefix<>''),
 public_base TEXT NOT NULL,
 created_at_ms INTEGER NOT NULL,
 CHECK(private_bucket<>public_bucket)
);
CREATE TRIGGER media_storage_binding_immutable BEFORE UPDATE ON project_media_storage_bindings BEGIN
 SELECT RAISE(ABORT,'Media physical binding cannot change');
END;
CREATE TRIGGER media_storage_binding_retained BEFORE DELETE ON project_media_storage_bindings BEGIN
 SELECT RAISE(ABORT,'Media physical binding is retained');
END;
CREATE TRIGGER media_ticket_known_storage BEFORE INSERT ON media_upload_tickets
 WHEN NOT EXISTS(SELECT 1 FROM project_media_storage_bindings b WHERE b.project_id=NEW.project_id) BEGIN
 SELECT RAISE(ABORT,'Media requires a known physical binding');
END;
