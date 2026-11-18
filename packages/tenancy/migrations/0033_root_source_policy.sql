-- Only an authenticated operator deployment may write these rows. No module SQL grants.
CREATE TABLE root_source_deployments (
  deployment_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
);
CREATE TABLE root_source_pins (
  deployment_id TEXT NOT NULL REFERENCES root_source_deployments(deployment_id),
  slot TEXT NOT NULL CHECK (slot IN ('personal', 'platform', 'content')),
  pin_id TEXT NOT NULL,
  module_id TEXT NOT NULL,
  path TEXT NOT NULL,
  provider TEXT,
  integrity TEXT NOT NULL,
  source_url TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  PRIMARY KEY (deployment_id, slot, pin_id)
);
-- A pin mutation always invalidates outstanding invocation seals, including disable/re-enable.
CREATE TRIGGER root_source_pin_insert AFTER INSERT ON root_source_pins BEGIN
  UPDATE root_source_deployments SET revision = revision + 1 WHERE deployment_id = NEW.deployment_id;
END;
CREATE TRIGGER root_source_pin_update AFTER UPDATE ON root_source_pins BEGIN
  UPDATE root_source_deployments SET revision = revision + 1 WHERE deployment_id IN (OLD.deployment_id, NEW.deployment_id);
END;
CREATE TRIGGER root_source_pin_delete AFTER DELETE ON root_source_pins BEGIN
  UPDATE root_source_deployments SET revision = revision + 1 WHERE deployment_id = OLD.deployment_id;
END;
-- Revocation never revives an old invocation seal when a deployment is enabled again.
CREATE TRIGGER root_source_deployment_toggle AFTER UPDATE OF enabled ON root_source_deployments
WHEN NEW.enabled IS NOT OLD.enabled AND NEW.revision = OLD.revision BEGIN
  UPDATE root_source_deployments SET revision = revision + 1 WHERE deployment_id = NEW.deployment_id;
END;
CREATE TRIGGER root_source_deployment_revision BEFORE UPDATE OF revision ON root_source_deployments
WHEN NEW.revision <= OLD.revision BEGIN SELECT RAISE(ABORT,'Root source revision must increase'); END;
CREATE TRIGGER root_source_deployment_identity BEFORE UPDATE OF deployment_id ON root_source_deployments
BEGIN SELECT RAISE(ABORT,'Root source deployment identity is immutable'); END;
CREATE TRIGGER root_source_deployment_retention BEFORE DELETE ON root_source_deployments
BEGIN SELECT RAISE(ABORT,'Root source deployment history cannot be deleted'); END;
