// THE REGISTRY'S SCHEMA as a module: the same statements as the plain SQL files in ../migrations/,
// which wrangler applies to D1 — kept here too so a host can apply them to a project's own database
// (ADR-0087: the registry as the cabinet project's database). A unit test keeps the two in step;
// a new migration is a new file there and a new entry here, in order.

/** one step of the schema, by name — applied once, in order */
export interface IMigration {
  readonly name: string;
  readonly sql: string;
}

export const REGISTRY_MIGRATIONS: readonly IMigration[] = [
  {
    name: '0001_init',
    sql: `-- The platform's tenancy: people, projects, memberships.
-- Portable SQL (the subset SQLite/D1 and Postgres share); text timestamps (ISO 8601), ids made by
-- the application. Logins are stored case folded (GitHub logins are case-insensitive).

CREATE TABLE users (
  via TEXT NOT NULL,
  login TEXT NOT NULL,
  -- how many projects the person may own: new people 0, the platform raises it
  project_limit INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (via, login)
);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  -- the project's address: <subdomain>.<platform domain>
  subdomain TEXT NOT NULL UNIQUE,
  -- provisioning | active | suspended | deleting
  status TEXT NOT NULL,
  -- shared (the platform's common worker) | dedicated (a worker of its own)
  mode TEXT NOT NULL,
  -- NULL: the platform's shared bucket
  storage_bucket TEXT,
  storage_prefix TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE members (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  via TEXT NOT NULL,
  login TEXT NOT NULL,
  -- owner | editor
  role TEXT NOT NULL,
  PRIMARY KEY (project_id, via, login)
);

CREATE INDEX members_by_user ON members (via, login);
`,
  },
  {
    name: '0002_public_origin',
    sql: `-- A project's PUBLIC origin: the address its pages are published under when that is not the
-- project's own site — a client's domain proxying the pages (canonical addresses, the sitemap
-- name it). NULL: the project's site is its public origin.
ALTER TABLE projects ADD COLUMN public_origin TEXT;
`,
  },
  {
    name: '0003_namespace',
    sql: `-- A project's NAMESPACE: the author name its own prefabs (and modules, should it get code) are
-- referenced by — \`_ns_<namespace>_t_prefab_n_<name>_v_live\`. Given at creation from the subdomain
-- and kept when the site is renamed; unique, like a library's.
ALTER TABLE projects ADD COLUMN namespace TEXT;
UPDATE projects SET namespace = subdomain WHERE namespace IS NULL;
CREATE UNIQUE INDEX projects_namespace ON projects (namespace);
`,
  },
  {
    name: '0004_disabled_distributions',
    sql: `-- The distributions a project has DISCONNECTED (by namespace), as a JSON array of strings: the
-- editor offers their blocks no more and the site stops composing them. NULL: none — every
-- distribution of the platform is connected, the new ones as they come.
ALTER TABLE projects ADD COLUMN disabled_distributions TEXT;
`,
  },
  {
    name: '0005_access',
    sql: `-- ACCESS TOKENS: a person acting on the platform from a program (the CLI, CI, an LLM). The token is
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
`,
  },
  {
    name: '0006_secrets',
    sql: `-- A PROJECT'S SECRETS and plain settings, one table for both: what its server modules ask for by
-- name (a database token, a mail key, a sender address). A secret's value is sealed (AES-GCM under
-- the platform's root key, bound to the project, scope and name); a setting's is kept as is.
-- SCOPE is a path: \`/\` (the whole project), \`/<namespace>\` (a distribution), \`/<namespace>/<module>\`
-- (one server module, without its version) — a module gets the narrowest one that names it.
-- KEY_VERSION says which root key sealed a value: 0 until the key is ever rotated.
CREATE TABLE project_secrets (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  name TEXT NOT NULL,
  value TEXT NOT NULL,
  is_secret INTEGER NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  -- \`<via>:<login>\` of whoever set it last
  updated_by TEXT,
  PRIMARY KEY (project_id, scope, name)
);
`,
  },
  {
    name: '0007_tile_palettes',
    sql: `-- TILE PALETTES (ADR-0070 step B): a released set of tiles of one brand, a tile host of its own — the
-- folder \`palettes/<brand>/\` of the platform's code stores. A palette belongs to a project, whose
-- members publish into it; a project's own palette takes the project's namespace as its brand, so
-- brands stay unique among palettes and projects alike.
CREATE TABLE tile_palettes (
  brand TEXT PRIMARY KEY,
  -- the project whose members publish into it
  project_id TEXT NOT NULL REFERENCES projects (id),
  created_at TEXT NOT NULL
);

-- The palettes a project's site takes tiles from besides the platform's, in the order attached:
-- the factory reads their tile hosts after the platform's.
CREATE TABLE palette_attachments (
  project_id TEXT NOT NULL REFERENCES projects (id),
  brand TEXT NOT NULL REFERENCES tile_palettes (brand),
  attached_at TEXT NOT NULL,
  PRIMARY KEY (project_id, brand)
);

CREATE INDEX palette_attachments_by_brand ON palette_attachments (brand);
`,
  },
  {
    name: '0008_github_installations',
    sql: `-- A PERSON'S GITHUB INSTALLATIONS: where they installed the platform's GitHub App — on their own
-- account or an organization's — and so which repositories the assistant may read for them (the
-- installation names them). Written once GitHub says, with the person's own token, that the
-- installation is theirs to use.
CREATE TABLE github_installations (
  via TEXT NOT NULL,
  login TEXT NOT NULL,
  installation_id INTEGER NOT NULL,
  -- the account it is installed on (a login or an organization)
  account TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (via, login, installation_id)
);
`,
  },
  {
    name: '0009_project_resources',
    sql: `-- A PROJECT'S RESOURCES: what lies outside the platform and belongs to the project's story — the
-- repository its site's code came from, the address of the site it moved away from. The assistant
-- reads them for any of the project's editors; the workbench lists them. One row a resource: its
-- id is its kind and what it names (\`github:owner/repo\`, \`web:https://old.example\`).
CREATE TABLE project_resources (
  project_id TEXT NOT NULL REFERENCES projects (id),
  id TEXT NOT NULL,
  -- github | web
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  -- what the kind needs, as JSON: a repository's full name and the installation that reads it; an address
  ref TEXT NOT NULL,
  -- who linked it: a repository is read through their installation of the platform's GitHub app
  added_via TEXT NOT NULL,
  added_login TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (project_id, id)
);
`,
  },
  {
    name: '0010_project_icon',
    sql: `-- A PROJECT'S ICON: the address of a picture in its media — the project's face in the cabinet and
-- the workbench, and every page's icon unless a page names its own (ADR-0082). NULL: none chosen.
ALTER TABLE projects ADD COLUMN icon TEXT;
`,
  },
  {
    name: '0011_project_journal',
    sql: `-- A PROJECT'S JOURNAL: what was changed on its site and when — pages published, blocks released,
-- its icon — written by the platform itself as the changes happen, never by a model (ADR-0081).
-- Read newest first; the notes say why, the journal says what.
CREATE TABLE project_journal (
  project_id TEXT NOT NULL REFERENCES projects (id),
  at TEXT NOT NULL,
  by_via TEXT NOT NULL,
  by_login TEXT NOT NULL,
  -- assistant | editor
  source TEXT NOT NULL,
  -- what changed it: the tool's or the action's name
  action TEXT NOT NULL,
  summary TEXT NOT NULL
);

CREATE INDEX project_journal_by_project ON project_journal (project_id, at);
`,
  },
  {
    name: '0012_served_palettes',
    sql: `-- A PALETTE TAKEN AS A SERVICE (ADR-0090): its blocks render at this site, its server runs at its
-- publisher. Attached with the publisher's origin in served_by: the site takes the palette's public
-- code only (its blocks, their pages), never its server code. NULL: taken as code, as before.
ALTER TABLE palette_attachments ADD COLUMN served_by TEXT;
`,
  },
  {
    name: '0013_token_scope',
    sql: `-- A TOKEN'S SCOPE: what a token may open besides nothing. NULL — whatever its person may (the CLI's, a
-- CI's). 'palette:<brand>' — one tile palette's code through the platform's API, and nothing else: no
-- site, no cabinet — the token a service gets for one turn to write a site's blocks (ADR-0090).
ALTER TABLE access_tokens ADD COLUMN scope TEXT;
`,
  },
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
INSERT INTO project_roles (project_id, id, title, allowances, includes) SELECT id, 'editor', 'Editor', '[{"permission":"content.read","scopeId":"common"},{"permission":"content.edit","scopeId":"common"},{"permission":"content.publish","scopeId":"common"},{"permission":"assistant.use","scopeId":"common"}]', '[]' FROM projects;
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
  {
    name: '0018_oidc_attempts',
    sql: `-- One-use OIDC code-flow attempts, held only by the identity service.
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
`,
  },
  {
    name: '0019_identity_sessions',
    sql: `-- A session is one absolute family: refresh rotation never extends expires_at.
CREATE TABLE identity_sessions (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('session', 'program')),
  grant_id TEXT,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  CHECK (expires_at > created_at),
  CHECK ((kind = 'session' AND grant_id IS NULL) OR (kind = 'program' AND grant_id IS NOT NULL))
);

CREATE INDEX identity_sessions_by_person ON identity_sessions (person_id, created_at);

-- Consumed hashes remain recognizable until the family ends, so reuse revokes descendants.
-- Bearer values are never stored. Each hash can have at most one replacement.
CREATE TABLE identity_refresh (
  hash TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES identity_sessions (id) ON DELETE CASCADE,
  used_at INTEGER,
  previous_hash TEXT UNIQUE
);

CREATE INDEX identity_refresh_by_session ON identity_refresh (session_id);
`,
  },
  {
    name: '0020_identity_grants',
    sql: `-- Immutable concrete consent ceilings. Only revoked_at changes after insertion.
CREATE TABLE identity_grants (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES identity_sessions (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('program', 'delegated')),
  audience TEXT NOT NULL,
  ceiling TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  parent_id TEXT REFERENCES identity_grants (id),
  parent_token_id TEXT,
  CHECK (expires_at > issued_at),
  CHECK ((kind = 'program' AND parent_id IS NULL AND parent_token_id IS NULL)
      OR (kind = 'delegated' AND parent_token_id IS NOT NULL))
);

CREATE INDEX identity_grants_by_session ON identity_grants (session_id);
CREATE INDEX identity_grants_by_person ON identity_grants (person_id, issued_at);
`,
  },
  {
    name: '0021_identity_codes',
    sql: `-- Opaque authorization codes are one-use across the whole installation.
-- A browser code is redeemed only through a trusted server binding; public clients get program codes.
CREATE TABLE identity_codes (
  hash TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('browser', 'program')),
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES identity_sessions (id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  ceiling TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  CHECK (expires_at > created_at),
  CHECK ((mode = 'browser' AND ceiling IS NULL) OR (mode = 'program' AND ceiling IS NOT NULL))
);

CREATE INDEX identity_codes_by_expiry ON identity_codes (expires_at);
`,
  },
  {
    name: '0022_identity_clients',
    sql: `-- Public OAuth refreshes retain their exact client binding for the entire program family.
ALTER TABLE identity_sessions ADD COLUMN client_id TEXT CHECK (client_id IS NULL OR kind = 'program');

CREATE TABLE identity_oauth_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  grant_types TEXT NOT NULL
);
`,
  },
  {
    name: '0023_identity_authorization_requests',
    sql: `-- A browser/program authorization is confirmed once by the interactive family that saw its proposal.
CREATE TABLE identity_authorization_requests (
  hash TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('browser', 'program')),
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  state TEXT NOT NULL,
  label TEXT NOT NULL,
  resource TEXT,
  browser_project_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  person_id TEXT REFERENCES users (id) ON DELETE CASCADE,
  session_id TEXT REFERENCES identity_sessions (id) ON DELETE CASCADE,
  templates TEXT,
  CHECK (expires_at > created_at),
  CHECK ((person_id IS NULL AND session_id IS NULL AND templates IS NULL)
      OR (person_id IS NOT NULL AND session_id IS NOT NULL AND templates IS NOT NULL))
);

CREATE INDEX identity_authorization_requests_by_expiry ON identity_authorization_requests (expires_at);
`,
  },
  {
    name: '0024_identity_bootstrap',
    sql: `-- Operator-confirmed stable provider identities are bound once, after verified OIDC sign-in.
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
`,
  },
];
