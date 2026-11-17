-- PEOPLE BY THE PLATFORM'S OWN ID. A person was the sign-in they came by and their login there — and
-- a login can be renamed, and taken by somebody else. Now a person is an id the platform gives them;
-- how a provider knows them (its own id for them, which never changes) is an IDENTITY linked to it,
-- and the login is only how they are shown. Memberships, tokens and installations name the id.
-- (The ids and the time are made by SQLite here — the one step that is not portable SQL.)

CREATE TABLE people (
  id TEXT PRIMARY KEY,
  -- how they are shown: the sign-in they last came by, and their login there
  via TEXT NOT NULL,
  login TEXT NOT NULL,
  -- how many projects the person may own; NULL — nobody set it: a newcomer's limit is theirs
  project_limit INTEGER,
  created_at TEXT NOT NULL
);

INSERT INTO people (id, via, login, project_limit, created_at)
  SELECT 'u_' || lower(hex(randomblob(16))), lower(via), lower(login), project_limit, created_at FROM users;

-- whoever is named anywhere without a record of their own gets one
INSERT INTO people (id, via, login, project_limit, created_at)
  SELECT 'u_' || lower(hex(randomblob(16))), named.via, named.login, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM (
    SELECT lower(via) AS via, lower(login) AS login FROM members
    UNION SELECT lower(via), lower(login) FROM access_tokens
    UNION SELECT lower(via), lower(login) FROM github_installations
  ) AS named
  WHERE NOT EXISTS (SELECT 1 FROM people p WHERE p.via = named.via AND p.login = named.login);

DROP TABLE users;
ALTER TABLE people RENAME TO users;

-- HOW A PROVIDER KNOWS A PERSON. SUBJECT is the provider's own id for them; NULL — they have not
-- signed in since it is kept, or were named by their login alone (an invitation): the first sign-in
-- under that login takes the identity, and its subject is theirs from then on.
CREATE TABLE identities (
  user_id TEXT NOT NULL REFERENCES users (id),
  issuer TEXT NOT NULL,
  subject TEXT,
  -- how the provider calls them now — kept as the last sign-in said
  login TEXT NOT NULL,
  created_at TEXT NOT NULL,
  -- the last sign-in by it; NULL — none yet
  seen_at TEXT
);

CREATE UNIQUE INDEX identities_by_subject ON identities (issuer, subject);
CREATE INDEX identities_by_login ON identities (issuer, login);
CREATE INDEX identities_by_user ON identities (user_id);

INSERT INTO identities (user_id, issuer, subject, login, created_at)
  SELECT id, via, NULL, login, created_at FROM users;

CREATE TABLE members_by_id (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users (id),
  -- owner | editor
  role TEXT NOT NULL,
  PRIMARY KEY (project_id, user_id)
);

INSERT INTO members_by_id (project_id, user_id, role)
  SELECT m.project_id, u.id, m.role FROM members m JOIN users u ON u.via = lower(m.via) AND u.login = lower(m.login);

DROP TABLE members;
ALTER TABLE members_by_id RENAME TO members;
CREATE INDEX members_by_user ON members (user_id);

CREATE TABLE access_tokens_by_id (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users (id),
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_used_at TEXT,
  scope TEXT
);

INSERT INTO access_tokens_by_id (id, hash, user_id, label, created_at, expires_at, last_used_at, scope)
  SELECT t.id, t.hash, u.id, t.label, t.created_at, t.expires_at, t.last_used_at, t.scope
  FROM access_tokens t JOIN users u ON u.via = lower(t.via) AND u.login = lower(t.login);

DROP TABLE access_tokens;
ALTER TABLE access_tokens_by_id RENAME TO access_tokens;
CREATE INDEX access_tokens_by_user ON access_tokens (user_id);

CREATE TABLE github_installations_by_id (
  user_id TEXT NOT NULL REFERENCES users (id),
  installation_id INTEGER NOT NULL,
  -- the account it is installed on (a login or an organization)
  account TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, installation_id)
);

INSERT INTO github_installations_by_id (user_id, installation_id, account, created_at)
  SELECT u.id, g.installation_id, g.account, g.created_at
  FROM github_installations g JOIN users u ON u.via = lower(g.via) AND u.login = lower(g.login);

DROP TABLE github_installations;
ALTER TABLE github_installations_by_id RENAME TO github_installations;

-- Preserve legacy resources and journal as a closed primary-registry archive.
-- An operator must verify per-project backfill and restore before retiring these tables.
-- Their original project foreign keys remain: no implicit deletion or cascade is authorized.

-- the CLI's sign-in requests live ten minutes: the open ones are asked again
DROP TABLE sign_in_requests;
CREATE TABLE sign_in_requests (
  user_code TEXT PRIMARY KEY,
  poll_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  -- who approved it; NULL — nobody yet
  approved_by TEXT REFERENCES users (id)
);
