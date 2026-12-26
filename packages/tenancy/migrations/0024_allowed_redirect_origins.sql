-- Project-level allowlist of external HTTPS redirect origins (exact origins and https://*.domain wildcards).
ALTER TABLE projects ADD COLUMN allowed_redirect_origins TEXT;
