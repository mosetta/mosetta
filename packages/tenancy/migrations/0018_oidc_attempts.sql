-- One-use OIDC code-flow attempts, held only by the identity service.
-- The browser presents a random host-only cookie; only its SHA-256 digest is stored.
CREATE TABLE oidc_attempts (
  state TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL,
  nonce TEXT NOT NULL,
  pkce_verifier TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  return_to TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX oidc_attempts_by_expiry ON oidc_attempts (expires_at);
