-- Root-only technical HMAC intents. These are never human sessions/grants.
CREATE TABLE service_technical_attempts (
 proof_digest TEXT PRIMARY KEY,
 consumer_project_id TEXT REFERENCES projects(id),
 consumer_source_key TEXT,
 consumer_generation INTEGER,
 publisher_project_id TEXT REFERENCES projects(id),
 publisher_source_key TEXT,
 publisher_generation INTEGER,
 consumer_origin TEXT NOT NULL,
 publisher_origin TEXT NOT NULL,
 brand TEXT NOT NULL,
 version TEXT NOT NULL,
 grant_json TEXT NOT NULL CHECK(json_valid(grant_json)),
 expires_at_ms INTEGER NOT NULL,
 state TEXT NOT NULL CHECK(state IN('active','uncertain','completed')),
 publisher_state TEXT NOT NULL CHECK(publisher_state IN('none','claimed','completed','uncertain')),
 installation_id TEXT,
 CHECK(consumer_project_id IS NOT NULL OR publisher_project_id IS NOT NULL),
 CHECK((consumer_project_id IS NULL AND consumer_source_key IS NULL AND consumer_generation IS NULL) OR (consumer_project_id IS NOT NULL AND consumer_source_key IS NOT NULL AND consumer_generation IS NOT NULL)),
 CHECK((publisher_project_id IS NULL AND publisher_source_key IS NULL AND publisher_generation IS NULL) OR (publisher_project_id IS NOT NULL AND publisher_source_key IS NOT NULL AND publisher_generation IS NOT NULL))
);
CREATE INDEX service_technical_consumer ON service_technical_attempts(consumer_project_id,state);
CREATE INDEX service_technical_publisher ON service_technical_attempts(publisher_project_id,state);
CREATE UNIQUE INDEX service_technical_pending_pair ON service_technical_attempts(consumer_origin,publisher_origin,brand) WHERE state<>'completed';
CREATE TRIGGER service_technical_identity BEFORE UPDATE OF proof_digest,consumer_project_id,consumer_source_key,consumer_generation,publisher_project_id,publisher_source_key,publisher_generation,consumer_origin,publisher_origin,brand,version,grant_json,expires_at_ms ON service_technical_attempts
 BEGIN SELECT RAISE(ABORT,'Technical intent is immutable'); END;
CREATE TRIGGER service_technical_retained BEFORE DELETE ON service_technical_attempts
 BEGIN SELECT RAISE(ABORT,'Technical intent history is retained'); END;
CREATE TRIGGER service_technical_terminal BEFORE UPDATE OF state ON service_technical_attempts
 WHEN OLD.state<>'active' AND NEW.state<>OLD.state BEGIN SELECT RAISE(ABORT,'Technical intent cannot restart'); END;
CREATE TRIGGER service_technical_publisher_terminal BEFORE UPDATE OF publisher_state ON service_technical_attempts
 WHEN NEW.publisher_state<>OLD.publisher_state AND NOT(
 (OLD.publisher_state='none' AND NEW.publisher_state='claimed') OR
 (OLD.publisher_state='claimed' AND NEW.publisher_state IN('completed','uncertain')))
 BEGIN SELECT RAISE(ABORT,'Technical publisher claim cannot restart'); END;
CREATE TRIGGER service_technical_retirement BEFORE UPDATE OF status ON projects
 WHEN NEW.status='deleting' AND OLD.status<>'deleting' BEGIN
 SELECT CASE WHEN EXISTS(SELECT 1 FROM service_technical_attempts t WHERE t.state<>'completed'
 AND (t.consumer_project_id IN(SELECT OLD.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=OLD.id)
 OR t.publisher_project_id IN(SELECT OLD.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=OLD.id)))
 THEN RAISE(ABORT,'Technical service I/O is pending') END;
END;
CREATE TRIGGER service_technical_source BEFORE UPDATE OF source_key,source_generation ON project_resource_catalogues
 WHEN (NEW.source_key IS NOT OLD.source_key OR NEW.source_generation<>OLD.source_generation)
 AND EXISTS(SELECT 1 FROM service_technical_attempts t WHERE t.state<>'completed'
 AND (t.consumer_project_id=OLD.project_id OR t.publisher_project_id=OLD.project_id))
 BEGIN SELECT RAISE(ABORT,'Technical source is busy'); END;
