-- Allow hiding ended (revoked or expired) sessions and program keys from /account
-- without violating historical foreign keys such as project_invitations.issuer_session_id.
ALTER TABLE identity_sessions ADD COLUMN dismissed_at INTEGER;
