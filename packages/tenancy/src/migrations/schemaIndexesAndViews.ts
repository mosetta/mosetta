export const SCHEMA_INDEXES_AND_VIEWS = `-- Views and indexes.

CREATE VIEW project_invitation_audit AS SELECT id AS invitation_id, project_id, issuer_id, issuer_session_id,
  issuer_grant_id, role_ids, json_extract(origin_json, '$.provenance.proof.via') AS through_json,
  json_extract(origin_json, '$.provenance.catalogue') AS issued_source_json,
  created_at_ms, expires_at_ms, state AS result, accepted_by, changed_by, changed_at_ms
FROM project_invitations;

CREATE INDEX access_tokens_by_user ON access_tokens (user_id);

CREATE INDEX grants_by_user ON grants (user_id);

CREATE INDEX identities_by_login ON identities (issuer, login);

CREATE UNIQUE INDEX identities_by_subject ON identities (issuer, subject);

CREATE INDEX identities_by_user ON identities (user_id);

CREATE INDEX identity_activity_by_person ON identity_session_activity (person_id, last_verified_at_ms);

CREATE INDEX identity_authorization_requests_by_expiry ON identity_authorization_requests (expires_at);

CREATE INDEX identity_codes_by_expiry ON identity_codes (expires_at);

CREATE INDEX identity_devices_expiry ON identity_devices(expires_at);

CREATE INDEX identity_grants_by_person ON identity_grants (person_id, issued_at);

CREATE INDEX identity_grants_by_session ON identity_grants (session_id);

CREATE INDEX identity_refresh_by_session ON identity_refresh (session_id);

CREATE INDEX identity_sessions_by_person ON identity_sessions (person_id, created_at);

CREATE INDEX oidc_attempts_by_expiry ON oidc_attempts (expires_at);

CREATE INDEX palette_attachments_by_brand ON palette_attachments (brand);

CREATE UNIQUE INDEX project_content_entities_active_name ON project_content_entities (project_id, kind, name) WHERE deleted = 0;

CREATE INDEX project_content_entities_lookup ON project_content_entities (project_id, kind, name, deleted);

CREATE INDEX project_creations_by_template ON project_creations(template_project_id);

CREATE INDEX project_creations_held_by_person ON project_creations(person_id,state);

CREATE INDEX project_domains_by_project ON project_domains(project_id);

CREATE INDEX project_external_tile_hosts_by_project ON project_external_tile_hosts(project_id);

CREATE INDEX project_invitations_pending ON project_invitations (project_id, state, expires_at_ms);

CREATE INDEX project_io_catalogue_project ON project_io_catalogue_projects(project_id,operation_id);

CREATE INDEX project_io_project_state ON project_io_operations(project_id,state,target_name);

CREATE INDEX project_journal_by_project ON project_journal (project_id, at);

CREATE INDEX project_retirements_actor ON project_retirements(person_id,retired_at_ms);

CREATE UNIQUE INDEX projects_namespace ON projects (namespace);

CREATE UNIQUE INDEX resource_active_lookup ON resource_ownership (project_id, kind, lookup_key) WHERE state = 'live';

CREATE INDEX service_technical_consumer ON service_technical_attempts(consumer_project_id,state);

CREATE UNIQUE INDEX service_technical_pending_pair ON service_technical_attempts(consumer_origin,publisher_origin,brand) WHERE state<>'completed';

CREATE INDEX service_technical_publisher ON service_technical_attempts(publisher_project_id,state);

CREATE UNIQUE INDEX tile_palettes_id ON tile_palettes(id);
`;
