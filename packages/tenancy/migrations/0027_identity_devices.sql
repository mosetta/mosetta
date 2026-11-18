-- Root device authorization reuses program consent and S256 authorization-code exchange.
CREATE TABLE identity_devices (
  hash TEXT PRIMARY KEY,
  user_hash TEXT NOT NULL UNIQUE,
  state_hash TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL REFERENCES identity_oauth_clients(id),
  challenge TEXT NOT NULL,
  authorization_nonce TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  interval_seconds INTEGER NOT NULL,
  next_poll_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','approved','denied')),
  code TEXT,
  consumed_at INTEGER,
  poll_result TEXT NOT NULL DEFAULT 'pending' CHECK(poll_result IN ('pending','approved','denied','slow_down'))
);
CREATE INDEX identity_devices_expiry ON identity_devices(expires_at);

-- The host supplies a trusted client address; only its hash is kept here.
CREATE TABLE identity_device_attempts (
  key_hash TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL,
  hits INTEGER NOT NULL
);
