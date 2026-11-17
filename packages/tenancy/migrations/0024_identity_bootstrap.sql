-- Operator-confirmed stable provider identities are bound once, after verified OIDC sign-in.
-- Person IDs come from the real migrated registry. No display name or email participates.
CREATE TABLE identity_bootstrap (
  issuer TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_subject TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES users (id),
  created_at TEXT NOT NULL,
  bound_subject TEXT,
  bound_at TEXT,
  PRIMARY KEY (issuer, provider, provider_subject),
  UNIQUE (issuer, person_id),
  UNIQUE (issuer, bound_subject),
  CHECK ((bound_subject IS NULL AND bound_at IS NULL) OR (bound_subject IS NOT NULL AND bound_at IS NOT NULL))
);
