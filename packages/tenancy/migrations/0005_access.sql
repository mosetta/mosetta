-- ACCESS TOKENS: a person acting on the platform from a program (the CLI, CI, an LLM). The token is
-- shown to its owner once; only its SHA-256 (hex) is kept. Revoking deletes the row.
CREATE TABLE access_tokens (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL UNIQUE,
  via TEXT NOT NULL,
  login TEXT NOT NULL,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_used_at TEXT
);

CREATE INDEX access_tokens_by_user ON access_tokens (via, login);

-- SIGN-IN REQUESTS of the CLI (a device flow): the code a person approves in the browser, the
-- CLI's poll secret (SHA-256, hex), and who approved it. Taken once, when the CLI polls after the
-- approval; the token is made at that moment, never stored in the clear.
CREATE TABLE sign_in_requests (
  user_code TEXT PRIMARY KEY,
  poll_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  approved_via TEXT,
  approved_login TEXT
);
