import type { IMigration } from './types';

export const PEOPLE_AND_ROLES_MIGRATIONS: readonly IMigration[] = [
  {
    name: '0014_people_by_id',
    sql: `-- PEOPLE BY THE PLATFORM'S OWN ID. A person was the sign-in they came by and their login there — and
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
`,
  },
  {
    name: '0015_roles_and_grants',
    sql: `-- ROLES AND WHO HOLDS THEM. A member held one role of two; now a person may hold several roles on a
-- project, each for the whole site or for a part of it, and a project may define roles of its own
-- beside the ones every project has (owner, editor): named sets of permissions that may include
-- other roles. A person is a project's member while they hold any role there.

CREATE TABLE grants (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users (id),
  role TEXT NOT NULL,
  -- the part of the site the role is given for: a path, or a pattern (pages/blog/*); '' — all of it
  scope TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (project_id, user_id, role, scope)
);

INSERT INTO grants (project_id, user_id, role, scope) SELECT project_id, user_id, role, '' FROM members;

DROP TABLE members;
CREATE INDEX grants_by_user ON grants (user_id);

-- a project's own roles: their permissions and the roles they include, each a JSON array of names
CREATE TABLE project_roles (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  permissions TEXT NOT NULL,
  includes TEXT NOT NULL,
  PRIMARY KEY (project_id, name)
);
`,
  },
  {
    name: '0016_project_scopes',
    sql: `-- Logical resource scopes have stable IDs within a project. Names are display fields.
CREATE TABLE project_scopes (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  title_key TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, id),
  UNIQUE (project_id, title_key)
);

INSERT INTO project_scopes (project_id, id, title, title_key, description, revision, created_at)
SELECT id, 'common', 'Common', 'common', '', 1, created_at FROM projects;
`,
  },
  {
    name: '0017_scoped_roles',
    sql: `-- Assignment scopes are replaced by operation/scope pairs inside stable role definitions.
-- Only the deployed Owner/Editor model is converted automatically. An unreleased custom/path
-- policy requires an explicit mapping before this migration, never an inferred broader grant.
CREATE TABLE role_transition_guard (
  violations INTEGER CONSTRAINT legacy_roles_require_explicit_mapping CHECK (violations = 0)
);
INSERT INTO role_transition_guard (violations)
SELECT (SELECT COUNT(*) FROM project_roles) + (SELECT COUNT(*) FROM grants WHERE scope <> '' OR role NOT IN ('owner', 'editor'));
DROP TABLE role_transition_guard;

ALTER TABLE grants RENAME TO old_role_grants;
DROP INDEX grants_by_user;
DROP TABLE project_roles;

CREATE TABLE project_access_versions (
  project_id TEXT PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  write_nonce TEXT
);
CREATE TABLE project_roles (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  allowances TEXT NOT NULL CHECK (json_valid(allowances)),
  includes TEXT NOT NULL CHECK (json_valid(includes)),
  PRIMARY KEY (project_id, id)
);
CREATE TABLE grants (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users (id),
  role_id TEXT NOT NULL,
  PRIMARY KEY (project_id, user_id, role_id),
  FOREIGN KEY (project_id, role_id) REFERENCES project_roles (project_id, id)
);
CREATE INDEX grants_by_user ON grants (user_id);

INSERT INTO project_access_versions (project_id, revision) SELECT id, 1 FROM projects;
INSERT INTO project_roles (project_id, id, title, allowances, includes) SELECT id, 'owner', 'Owner', '[{"permission":"*","scopeId":"*"}]', '[]' FROM projects;
INSERT INTO project_roles (project_id, id, title, allowances, includes) SELECT id, 'editor', 'Editor', '[{"permission":"content.read","scopeId":"common"},{"permission":"content.edit","scopeId":"common"},{"permission":"content.publish","scopeId":"common"}]', '[]' FROM projects;
INSERT INTO grants (project_id, user_id, role_id) SELECT project_id, user_id, role FROM old_role_grants;
DROP TABLE old_role_grants;

-- A scope change invalidates any role decision based on the previous scope catalogue.
CREATE TRIGGER scope_access_insert AFTER INSERT ON project_scopes BEGIN
  UPDATE project_access_versions SET revision = revision + 1, write_nonce = NULL WHERE project_id = NEW.project_id;
END;
CREATE TRIGGER scope_access_update AFTER UPDATE ON project_scopes BEGIN
  UPDATE project_access_versions SET revision = revision + 1, write_nonce = NULL WHERE project_id = NEW.project_id;
END;
CREATE TRIGGER scope_access_delete AFTER DELETE ON project_scopes BEGIN
  UPDATE project_access_versions SET revision = revision + 1, write_nonce = NULL WHERE project_id = OLD.project_id;
END;
`,
  },
];
