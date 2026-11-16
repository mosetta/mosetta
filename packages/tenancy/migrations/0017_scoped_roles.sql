-- Assignment scopes are replaced by operation/scope pairs inside stable role definitions.
-- Only the deployed Owner/Editor model is converted automatically. An unreleased custom/path
-- policy requires an explicit mapping before this migration, never an inferred broader grant.
CREATE TABLE role_transition_guard (
  violations INTEGER CONSTRAINT legacy_roles_require_explicit_mapping CHECK (violations = 0)
);
INSERT INTO role_transition_guard (violations)
SELECT (SELECT COUNT(*) FROM project_roles) + (SELECT COUNT(*) FROM grants WHERE scope <> '' OR role NOT IN ('owner', 'editor'));
DROP TABLE role_transition_guard;

ALTER TABLE grants RENAME TO old_role_grants;
DROP INDEX grants_by_user;
DROP TABLE project_roles;

CREATE TABLE project_access_versions (
  project_id TEXT PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  write_nonce TEXT
);
CREATE TABLE project_roles (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  allowances TEXT NOT NULL CHECK (json_valid(allowances)),
  includes TEXT NOT NULL CHECK (json_valid(includes)),
  PRIMARY KEY (project_id, id)
);
CREATE TABLE grants (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users (id),
  role_id TEXT NOT NULL,
  PRIMARY KEY (project_id, user_id, role_id),
  FOREIGN KEY (project_id, role_id) REFERENCES project_roles (project_id, id)
);
CREATE INDEX grants_by_user ON grants (user_id);

INSERT INTO project_access_versions (project_id, revision) SELECT id, 1 FROM projects;
INSERT INTO project_roles (project_id, id, title, allowances, includes) SELECT id, 'owner', 'Owner', '[{"permission":"*","scopeId":"*"}]', '[]' FROM projects;
INSERT INTO project_roles (project_id, id, title, allowances, includes) SELECT id, 'editor', 'Editor', '[{"permission":"content.read","scopeId":"common"},{"permission":"content.edit","scopeId":"common"},{"permission":"content.publish","scopeId":"common"},{"permission":"assistant.use","scopeId":"common"}]', '[]' FROM projects;
INSERT INTO grants (project_id, user_id, role_id) SELECT project_id, user_id, role FROM old_role_grants;
DROP TABLE old_role_grants;

-- A scope change invalidates any role decision based on the previous scope catalogue.
CREATE TRIGGER scope_access_insert AFTER INSERT ON project_scopes BEGIN
  UPDATE project_access_versions SET revision = revision + 1, write_nonce = NULL WHERE project_id = NEW.project_id;
END;
CREATE TRIGGER scope_access_update AFTER UPDATE ON project_scopes BEGIN
  UPDATE project_access_versions SET revision = revision + 1, write_nonce = NULL WHERE project_id = NEW.project_id;
END;
CREATE TRIGGER scope_access_delete AFTER DELETE ON project_scopes BEGIN
  UPDATE project_access_versions SET revision = revision + 1, write_nonce = NULL WHERE project_id = OLD.project_id;
END;
