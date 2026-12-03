export const IDENTITY_LIFECYCLE_SQL = `ALTER TABLE identity_oauth_clients ADD COLUMN retention_checked_at INTEGER;
CREATE INDEX identity_clients_retention ON identity_oauth_clients (COALESCE(retention_checked_at, created_at), id);
CREATE INDEX identity_devices_by_client ON identity_devices (client_id, expires_at);
CREATE INDEX identity_requests_by_client ON identity_authorization_requests (client_id, expires_at);
CREATE INDEX identity_codes_by_client ON identity_codes (client_id, expires_at);
CREATE INDEX identity_sessions_by_client ON identity_sessions (client_id, expires_at) WHERE revoked_at IS NULL;
`;
