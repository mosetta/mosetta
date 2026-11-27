import { MEDIA_RESOURCE_MIGRATION } from './resources/mediaResourceSchema';
import { MEDIA_UPLOAD_MIGRATION } from './resources/mediaSchema';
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
  {
    name: '0025_resource_reservations',
    sql: `-- Internal primary authority only. App SQL must never reach these tables.
CREATE TABLE resource_ownership (
  project_id TEXT NOT NULL REFERENCES projects (id),
  resource_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  lookup_key TEXT NOT NULL,
  incarnation TEXT NOT NULL,
  scope_id TEXT,
  access_version INTEGER NOT NULL CHECK (access_version > 0 AND access_version <= 9007199254740991),
  state TEXT NOT NULL CHECK (state IN ('live', 'tombstone')),
  active_operation_id TEXT REFERENCES resource_mutations (operation_id),
  PRIMARY KEY (project_id, resource_id),
  UNIQUE (project_id, incarnation),
  FOREIGN KEY (project_id, scope_id) REFERENCES project_scopes (project_id, id),
  CHECK ((state = 'live' AND scope_id IS NOT NULL) OR (state = 'tombstone' AND scope_id IS NULL AND active_operation_id IS NULL))
);
CREATE UNIQUE INDEX resource_active_lookup ON resource_ownership (project_id, kind, lookup_key) WHERE state = 'live';

CREATE TABLE resource_mutations (
  operation_id TEXT PRIMARY KEY,
  nonce TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  incarnation TEXT NOT NULL,
  access_version INTEGER NOT NULL CHECK (access_version > 0 AND access_version <= 9007199254740991),
  operation TEXT NOT NULL CHECK (operation IN ('save', 'publish', 'delete', 'move', 'metadata')),
  intent_json TEXT NOT NULL CHECK (json_valid(intent_json)),
  authority_json TEXT NOT NULL CHECK (json_valid(authority_json)),
  credential_key TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  recovery_payload TEXT,
  staging_ref TEXT,
  projection INTEGER NOT NULL CHECK (projection IN (0, 1)),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'uncertain', 'completed', 'cancelled')),
  created_at_ms INTEGER NOT NULL,
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  recovery_evidence TEXT,
  FOREIGN KEY (project_id, resource_id) REFERENCES resource_ownership (project_id, resource_id),
  CHECK ((recovery_payload IS NOT NULL) <> (staging_ref IS NOT NULL))
);
CREATE TABLE resource_projection_locks (
  project_id TEXT PRIMARY KEY REFERENCES projects (id),
  operation_id TEXT NOT NULL UNIQUE REFERENCES resource_mutations (operation_id)
);
CREATE TABLE resource_lookup_locks (
  project_id TEXT NOT NULL REFERENCES projects (id),
  kind TEXT NOT NULL,
  lookup_key TEXT NOT NULL,
  operation_id TEXT NOT NULL UNIQUE REFERENCES resource_mutations (operation_id),
  PRIMARY KEY (project_id, kind, lookup_key)
);
CREATE TRIGGER resource_create_lookup BEFORE INSERT ON resource_ownership
WHEN NEW.state = 'live' AND EXISTS (SELECT 1 FROM resource_lookup_locks l
  WHERE l.project_id = NEW.project_id AND l.kind = NEW.kind AND l.lookup_key = NEW.lookup_key)
BEGIN
  SELECT RAISE(ABORT, 'resource lookup is reserved');
END;

-- A transition may settle an intent but cannot rewrite what was authorized or its caller.
CREATE TRIGGER resource_mutation_immutable BEFORE UPDATE OF
  operation_id, nonce, project_id, resource_id, incarnation, access_version, operation,
  intent_json, authority_json, credential_key, payload_digest, recovery_payload, staging_ref, projection, created_at_ms
ON resource_mutations BEGIN
  SELECT RAISE(ABORT, 'resource mutation intent is immutable');
END;
CREATE TRIGGER resource_identity_immutable BEFORE UPDATE OF project_id, resource_id, kind, incarnation ON resource_ownership BEGIN
  SELECT RAISE(ABORT, 'resource identity is immutable');
END;
-- Lookup/scope changes require the exact completing move/delete intent while its lock is held.
CREATE TRIGGER resource_ownership_transition BEFORE UPDATE OF lookup_key, scope_id, access_version, state ON resource_ownership
WHEN (NEW.lookup_key IS NOT OLD.lookup_key OR NEW.scope_id IS NOT OLD.scope_id
  OR NEW.access_version IS NOT OLD.access_version OR NEW.state IS NOT OLD.state) AND NOT EXISTS (
  SELECT 1 FROM resource_mutations m WHERE m.operation_id = OLD.active_operation_id
    AND m.project_id = OLD.project_id AND m.resource_id = OLD.resource_id AND m.incarnation = OLD.incarnation
    AND m.access_version = OLD.access_version AND m.state = 'completed'
    AND ((m.operation = 'move' AND NEW.state = 'live' AND NEW.access_version = OLD.access_version + 1
      AND NEW.lookup_key = json_extract(m.intent_json, '$.move.lookupKey') AND NEW.scope_id = json_extract(m.intent_json, '$.move.scopeId'))
      OR (m.operation = 'delete' AND NEW.state = 'tombstone' AND NEW.scope_id IS NULL
        AND NEW.lookup_key = OLD.lookup_key AND NEW.access_version = OLD.access_version + 1))
) BEGIN
  SELECT RAISE(ABORT, 'resource ownership requires a completing mutation');
END;
`,
  },
  {
    name: '0026_resource_authority',
    sql: `-- Authoritative known operations. External catalogues are inputs, never a second SQL authority.
CREATE TABLE project_resource_catalogues (
  project_id TEXT PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  source_key TEXT,
  source_generation INTEGER NOT NULL DEFAULT 1 CHECK (source_generation > 0 AND source_generation < 9007199254740991),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0 AND revision < 9007199254740991),
  operations_hash TEXT,
  operations_json TEXT CHECK (operations_json IS NULL OR json_valid(operations_json)),
  checked_at_ms INTEGER,
  expires_at_ms INTEGER,
  CHECK ((operations_hash IS NULL AND operations_json IS NULL AND checked_at_ms IS NULL AND expires_at_ms IS NULL)
    OR (source_key IS NOT NULL AND operations_hash IS NOT NULL AND operations_json IS NOT NULL
      AND checked_at_ms IS NOT NULL AND expires_at_ms > checked_at_ms))
);
INSERT INTO project_resource_catalogues (project_id) SELECT id FROM projects;
CREATE TRIGGER resource_catalogue_project_insert AFTER INSERT ON projects BEGIN
  INSERT INTO project_resource_catalogues (project_id) VALUES (NEW.id);
END;
CREATE TRIGGER resource_catalogue_project_update AFTER UPDATE ON projects
WHEN OLD.subdomain IS NOT NEW.subdomain OR OLD.namespace IS NOT NEW.namespace OR OLD.status IS NOT NEW.status
  OR OLD.mode IS NOT NEW.mode OR OLD.storage_bucket IS NOT NEW.storage_bucket OR OLD.storage_prefix IS NOT NEW.storage_prefix
  OR OLD.public_origin IS NOT NEW.public_origin OR OLD.disabled_distributions IS NOT NEW.disabled_distributions
BEGIN
  UPDATE project_resource_catalogues SET source_generation = source_generation + 1,
    operations_hash = NULL, operations_json = NULL, checked_at_ms = NULL, expires_at_ms = NULL
  WHERE project_id = NEW.id OR project_id IN (SELECT a.project_id FROM palette_attachments a
    JOIN tile_palettes p ON p.brand = a.brand WHERE p.project_id = NEW.id);
END;
CREATE TRIGGER resource_catalogue_attachment_insert AFTER INSERT ON palette_attachments BEGIN
  UPDATE project_resource_catalogues SET source_generation = source_generation + 1,
    operations_hash = NULL, operations_json = NULL, checked_at_ms = NULL, expires_at_ms = NULL WHERE project_id = NEW.project_id;
END;
CREATE TRIGGER resource_catalogue_attachment_delete AFTER DELETE ON palette_attachments BEGIN
  UPDATE project_resource_catalogues SET source_generation = source_generation + 1,
    operations_hash = NULL, operations_json = NULL, checked_at_ms = NULL, expires_at_ms = NULL WHERE project_id = OLD.project_id;
END;
CREATE TRIGGER resource_catalogue_attachment_update AFTER UPDATE ON palette_attachments BEGIN
  UPDATE project_resource_catalogues SET source_generation = source_generation + 1,
    operations_hash = NULL, operations_json = NULL, checked_at_ms = NULL, expires_at_ms = NULL WHERE project_id IN (OLD.project_id, NEW.project_id);
END;
CREATE TRIGGER resource_catalogue_palette_update AFTER UPDATE ON tile_palettes BEGIN
  UPDATE project_resource_catalogues SET source_generation = source_generation + 1,
    operations_hash = NULL, operations_json = NULL, checked_at_ms = NULL, expires_at_ms = NULL
  WHERE project_id IN (SELECT project_id FROM palette_attachments WHERE brand IN (OLD.brand, NEW.brand));
END;

-- One executor wins. No API can reconstruct its runtime handle from this row or an op nonce.
CREATE TABLE resource_execution (
  operation_id TEXT PRIMARY KEY REFERENCES resource_mutations (operation_id),
  claim_nonce TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('owned', 'finished', 'uncertain')),
  step_count INTEGER NOT NULL DEFAULT 0 CHECK (step_count >= 0 AND step_count <= 128),
  claimed_at_ms INTEGER NOT NULL
);
CREATE TABLE resource_execution_steps (
  operation_id TEXT NOT NULL REFERENCES resource_execution (operation_id),
  step_id TEXT NOT NULL,
  step_nonce TEXT NOT NULL UNIQUE,
  step_order INTEGER NOT NULL,
  request_digest TEXT NOT NULL,
  authority_json TEXT NOT NULL CHECK (json_valid(authority_json)),
  state TEXT NOT NULL CHECK (state IN ('claimed', 'completed')),
  claimed_at_ms INTEGER NOT NULL,
  PRIMARY KEY (operation_id, step_id),
  UNIQUE (operation_id, step_order)
);
CREATE TRIGGER resource_execution_uncertain AFTER UPDATE OF state ON resource_mutations
WHEN NEW.state = 'uncertain' BEGIN
  UPDATE resource_execution SET state = 'uncertain' WHERE operation_id = NEW.operation_id;
END;
-- Once an executor could have started I/O, inspection/op nonce cannot finalize around it.
CREATE TRIGGER resource_execution_completion_guard BEFORE UPDATE OF state ON resource_mutations
WHEN OLD.state = 'reserved' AND NEW.state = 'completed'
  AND EXISTS (SELECT 1 FROM resource_execution WHERE operation_id = OLD.operation_id AND state <> 'finished')
BEGIN
  SELECT RAISE(ABORT, 'resource execution is not finished');
END;
CREATE TRIGGER resource_execution_step_immutable BEFORE UPDATE OF operation_id, step_id, step_nonce, step_order, request_digest, authority_json, claimed_at_ms ON resource_execution_steps BEGIN
  SELECT RAISE(ABORT, 'resource execution step is immutable');
END;
`,
  },
  { name: '0027_identity_devices', sql: `-- Root device authorization reuses program consent and S256 authorization-code exchange.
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
` },
  {
    name: '0028_content_plans',
    sql: `-- 0027 belongs to the CLI slice. Content initialization and plans never erase old audit rows.
CREATE TABLE resource_initializations (
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  operation_id TEXT NOT NULL UNIQUE REFERENCES resource_mutations (operation_id),
  state TEXT NOT NULL CHECK (state IN ('pending', 'committed', 'aborted')),
  PRIMARY KEY (project_id, resource_id),
  FOREIGN KEY (project_id, resource_id) REFERENCES resource_ownership (project_id, resource_id)
);
CREATE TABLE resource_content_plans (
  operation_id TEXT PRIMARY KEY REFERENCES resource_mutations (operation_id),
  claim_nonce TEXT NOT NULL REFERENCES resource_execution (claim_nonce),
  command_digest TEXT NOT NULL,
  plan_digest TEXT NOT NULL,
  staging_ref TEXT NOT NULL,
  stage_request_digest TEXT NOT NULL,
  steps_json TEXT NOT NULL CHECK (json_valid(steps_json)),
  created_at_ms INTEGER NOT NULL
);
CREATE TRIGGER resource_content_plan_immutable BEFORE UPDATE ON resource_content_plans BEGIN
  SELECT RAISE(ABORT, 'content plan is immutable');
END;
DROP TRIGGER resource_ownership_transition;
CREATE TRIGGER resource_ownership_transition BEFORE UPDATE OF lookup_key, scope_id, access_version, state ON resource_ownership
WHEN (NEW.lookup_key IS NOT OLD.lookup_key OR NEW.scope_id IS NOT OLD.scope_id
  OR NEW.access_version IS NOT OLD.access_version OR NEW.state IS NOT OLD.state) AND NOT EXISTS (
  SELECT 1 FROM resource_mutations m WHERE m.operation_id = OLD.active_operation_id
    AND m.project_id = OLD.project_id AND m.resource_id = OLD.resource_id AND m.incarnation = OLD.incarnation
    AND m.access_version = OLD.access_version
    AND ((m.state = 'completed' AND ((m.operation = 'move' AND NEW.state = 'live' AND NEW.access_version = OLD.access_version + 1
      AND NEW.lookup_key = json_extract(m.intent_json, '$.move.lookupKey') AND NEW.scope_id = json_extract(m.intent_json, '$.move.scopeId'))
      OR (m.operation = 'delete' AND NEW.state = 'tombstone' AND NEW.scope_id IS NULL
        AND NEW.lookup_key = OLD.lookup_key AND NEW.access_version = OLD.access_version + 1)))
      OR (m.state = 'cancelled' AND m.operation = 'save' AND NEW.state = 'tombstone' AND NEW.scope_id IS NULL
        AND NEW.lookup_key = OLD.lookup_key AND NEW.access_version = OLD.access_version + 1
        AND EXISTS (SELECT 1 FROM resource_initializations x WHERE x.project_id = m.project_id AND x.resource_id = m.resource_id
          AND x.operation_id = m.operation_id AND x.state = 'aborted')))
) BEGIN
  SELECT RAISE(ABORT, 'resource ownership requires a completing mutation');
END;
`,
  },
  MEDIA_UPLOAD_MIGRATION,
  {
    name: '0030_identity_session_activity',
    sql: `-- Sampled full-verification metadata, separate from immutable family/grant/access proof fields.
CREATE TABLE identity_session_activity (
  session_id TEXT PRIMARY KEY REFERENCES identity_sessions (id) ON DELETE CASCADE,
  person_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  last_verified_at_ms INTEGER NOT NULL CHECK (last_verified_at_ms >= 0),
  last_verified_kind TEXT NOT NULL CHECK (last_verified_kind IN ('session', 'program', 'delegated'))
);
CREATE INDEX identity_activity_by_person ON identity_session_activity (person_id, last_verified_at_ms);
`,
  },
  {
    name: '0031_project_invitations',
    sql: `-- Invitation capabilities persist only as hashes. History retains its original family references.
CREATE TABLE project_invitations (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  secret_hash TEXT NOT NULL UNIQUE CHECK (length(secret_hash) = 64),
  issuer_id TEXT NOT NULL REFERENCES users (id),
  issuer_session_id TEXT NOT NULL REFERENCES identity_sessions (id),
  issuer_grant_id TEXT REFERENCES identity_grants (id),
  role_ids TEXT NOT NULL CHECK (json_valid(role_ids) AND json_type(role_ids) = 'array' AND json_array_length(role_ids) > 0),
  ceiling TEXT NOT NULL CHECK (json_valid(ceiling) AND json_type(ceiling) = 'array'),
  origin_json TEXT NOT NULL CHECK (json_valid(origin_json)),
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms > created_at_ms),
  state TEXT NOT NULL CHECK (state IN ('pending', 'accepted', 'revoked')),
  accepted_by TEXT REFERENCES users (id),
  changed_by TEXT REFERENCES users (id),
  changed_at_ms INTEGER,
  write_nonce TEXT,
  CHECK ((state = 'accepted') = (accepted_by IS NOT NULL)),
  CHECK ((state = 'pending') = (changed_at_ms IS NULL))
);
CREATE INDEX project_invitations_pending ON project_invitations (project_id, state, expires_at_ms);
CREATE TRIGGER project_invitation_immutable BEFORE UPDATE OF id, project_id, secret_hash, issuer_id, issuer_session_id,
  issuer_grant_id, role_ids, ceiling, origin_json, created_at_ms, expires_at_ms ON project_invitations BEGIN
  SELECT RAISE(ABORT, 'invitation intent is immutable');
END;
CREATE TRIGGER project_invitation_terminal BEFORE UPDATE OF state, accepted_by, changed_by, changed_at_ms ON project_invitations
WHEN OLD.state <> 'pending' BEGIN
  SELECT RAISE(ABORT, 'invitation is terminal');
END;
CREATE TRIGGER project_invitation_history BEFORE DELETE ON project_invitations BEGIN
  SELECT RAISE(ABORT, 'invitation history is retained');
END;
CREATE VIEW project_invitation_audit AS SELECT id AS invitation_id, project_id, issuer_id, issuer_session_id,
  issuer_grant_id, role_ids, json_extract(origin_json, '$.provenance.proof.via') AS through_json,
  json_extract(origin_json, '$.provenance.catalogue') AS issued_source_json,
  created_at_ms, expires_at_ms, state AS result, accepted_by, changed_by, changed_at_ms
FROM project_invitations;
`,
  },
  MEDIA_RESOURCE_MIGRATION,
  { name: '0033_root_source_policy', sql: `-- Only an authenticated operator deployment may write these rows. No module SQL grants.
CREATE TABLE root_source_deployments (
  deployment_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
);
CREATE TABLE root_source_pins (
  deployment_id TEXT NOT NULL REFERENCES root_source_deployments(deployment_id),
  slot TEXT NOT NULL CHECK (slot IN ('personal', 'platform', 'content')),
  pin_id TEXT NOT NULL,
  module_id TEXT NOT NULL,
  path TEXT NOT NULL,
  provider TEXT,
  integrity TEXT NOT NULL,
  source_url TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  PRIMARY KEY (deployment_id, slot, pin_id)
);
-- A pin mutation always invalidates outstanding invocation seals, including disable/re-enable.
CREATE TRIGGER root_source_pin_insert AFTER INSERT ON root_source_pins BEGIN
  UPDATE root_source_deployments SET revision = revision + 1 WHERE deployment_id = NEW.deployment_id;
END;
CREATE TRIGGER root_source_pin_update AFTER UPDATE ON root_source_pins BEGIN
  UPDATE root_source_deployments SET revision = revision + 1 WHERE deployment_id IN (OLD.deployment_id, NEW.deployment_id);
END;
CREATE TRIGGER root_source_pin_delete AFTER DELETE ON root_source_pins BEGIN
  UPDATE root_source_deployments SET revision = revision + 1 WHERE deployment_id = OLD.deployment_id;
END;
-- Revocation never revives an old invocation seal when a deployment is enabled again.
CREATE TRIGGER root_source_deployment_toggle AFTER UPDATE OF enabled ON root_source_deployments
WHEN NEW.enabled IS NOT OLD.enabled AND NEW.revision = OLD.revision BEGIN
  UPDATE root_source_deployments SET revision = revision + 1 WHERE deployment_id = NEW.deployment_id;
END;
CREATE TRIGGER root_source_deployment_revision BEFORE UPDATE OF revision ON root_source_deployments
WHEN NEW.revision <= OLD.revision BEGIN SELECT RAISE(ABORT,'Root source revision must increase'); END;
CREATE TRIGGER root_source_deployment_identity BEFORE UPDATE OF deployment_id ON root_source_deployments
BEGIN SELECT RAISE(ABORT,'Root source deployment identity is immutable'); END;
CREATE TRIGGER root_source_deployment_retention BEFORE DELETE ON root_source_deployments
BEGIN SELECT RAISE(ABORT,'Root source deployment history cannot be deleted'); END;
` },
  { name: '0034_personal_memory', sql: `-- Root person-owned data. Project identifiers are context only, deliberately no project FK.
CREATE TABLE personal_memory_conversations (
  project_id TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES users(id),
  conversation_id TEXT NOT NULL,
  title TEXT NOT NULL,
  state_json TEXT NOT NULL CHECK(json_valid(state_json)),
  updated_at TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  PRIMARY KEY(project_id, person_id, conversation_id)
);
CREATE TABLE personal_memory_tasks (
  project_id TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES users(id),
  task_id TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  consumed_operation TEXT,
  PRIMARY KEY(project_id, person_id, task_id)
);
-- Approved offline imports preserve full originals, counters and provenance without runtime aliases.
CREATE TABLE personal_memory_imports (
  manifest_id TEXT NOT NULL,
  source_key TEXT NOT NULL,
  source_sha256 TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES users(id),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  PRIMARY KEY(manifest_id, source_key)
);
CREATE TABLE personal_memory_operations (
  operation_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES users(id),
  command TEXT NOT NULL CHECK(command IN ('keep', 'remove', 'take')),
  request_digest TEXT NOT NULL,
  request_json TEXT NOT NULL CHECK(json_valid(request_json)),
  at TEXT NOT NULL,
  response_json TEXT CHECK(response_json IS NULL OR json_valid(response_json))
);
CREATE TRIGGER personal_memory_command AFTER INSERT ON personal_memory_operations BEGIN
  INSERT INTO personal_memory_conversations(project_id,person_id,conversation_id,title,state_json,updated_at,operation_id)
    SELECT NEW.project_id,NEW.person_id,json_extract(NEW.request_json,'$.id'),json_extract(NEW.request_json,'$.title'),
      json_extract(NEW.request_json,'$.state'),NEW.at,NEW.operation_id WHERE NEW.command='keep'
    ON CONFLICT(project_id,person_id,conversation_id) DO UPDATE SET title=excluded.title,state_json=excluded.state_json,
      updated_at=excluded.updated_at,operation_id=excluded.operation_id;
  DELETE FROM personal_memory_conversations WHERE NEW.command='remove' AND project_id=NEW.project_id AND person_id=NEW.person_id
    AND conversation_id=json_extract(NEW.request_json,'$.id');
  DELETE FROM personal_memory_conversations WHERE NEW.command='keep' AND project_id=NEW.project_id AND person_id=NEW.person_id
    AND conversation_id IN (SELECT conversation_id FROM personal_memory_conversations WHERE project_id=NEW.project_id AND person_id=NEW.person_id
      ORDER BY updated_at DESC,operation_id DESC,conversation_id LIMIT -1 OFFSET 50);
  UPDATE personal_memory_operations SET response_json=(SELECT json_object('task',json_extract(payload_json,'$.task'),
      'from',json_extract(payload_json,'$.from')) FROM personal_memory_tasks WHERE project_id=NEW.project_id AND person_id=NEW.person_id
      AND consumed_operation IS NULL ORDER BY task_id LIMIT 1) WHERE operation_id=NEW.operation_id AND NEW.command='take';
  UPDATE personal_memory_tasks SET consumed_operation=NEW.operation_id WHERE NEW.command='take' AND project_id=NEW.project_id AND person_id=NEW.person_id
    AND task_id=(SELECT task_id FROM personal_memory_tasks WHERE project_id=NEW.project_id AND person_id=NEW.person_id
      AND consumed_operation IS NULL ORDER BY task_id LIMIT 1);
  UPDATE personal_memory_operations SET response_json=COALESCE(response_json,'null') WHERE operation_id=NEW.operation_id AND NEW.command='take';
  UPDATE personal_memory_operations SET response_json=(SELECT json_group_array(json_object('id',conversation_id,'title',title,'updatedAt',updated_at))
    FROM (SELECT conversation_id,title,updated_at FROM personal_memory_conversations WHERE project_id=NEW.project_id AND person_id=NEW.person_id
      ORDER BY updated_at DESC,operation_id DESC,conversation_id)) WHERE operation_id=NEW.operation_id AND NEW.command IN ('keep','remove');
END;
CREATE TRIGGER personal_memory_operation_immutable BEFORE UPDATE OF operation_id,project_id,person_id,command,request_digest,request_json,at
  ON personal_memory_operations BEGIN SELECT RAISE(ABORT,'personal operation is immutable'); END;
` },
  { name: '0035_project_provisioning', sql: `-- Existing projects stay ready. New Root creations use active + a separate serving hold.
ALTER TABLE projects ADD COLUMN ready INTEGER NOT NULL DEFAULT 1 CHECK (ready IN (0,1));
-- No project FK: retained requests/tombstones must never resurrect a deleted project or cascade.
CREATE TABLE project_creations (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES users(id),
  project_id TEXT NOT NULL UNIQUE,
  template_project_id TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  request_json TEXT NOT NULL CHECK(json_valid(request_json)),
  project_json TEXT NOT NULL CHECK(json_valid(project_json)),
  template_json TEXT NOT NULL CHECK(json_valid(template_json)),
  template_manifest_json TEXT CHECK(template_manifest_json IS NULL OR json_valid(template_manifest_json)),
  template_digest TEXT,
  source_key TEXT NOT NULL,
  source_generation INTEGER NOT NULL,
  proof_json TEXT NOT NULL CHECK(json_valid(proof_json)),
  source_policy_json TEXT NOT NULL CHECK(json_valid(source_policy_json)),
  nonce TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK(state IN ('running','uncertain','completed')),
  created_at_ms INTEGER NOT NULL,
  completed_at_ms INTEGER,
  result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
  UNIQUE(person_id,request_id)
);
CREATE INDEX project_creations_by_template ON project_creations(template_project_id);
CREATE INDEX project_creations_held_by_person ON project_creations(person_id,state);
CREATE TABLE project_creation_steps (
  creation_id TEXT NOT NULL REFERENCES project_creations(id),
  step_id TEXT NOT NULL,
  nonce TEXT NOT NULL UNIQUE,
  request_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('claimed','completed')),
  result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
  PRIMARY KEY(creation_id,step_id)
);
CREATE TRIGGER project_creation_immutable BEFORE UPDATE OF id,request_id,person_id,project_id,template_project_id,request_digest,request_json,project_json,template_json,source_key,source_generation,proof_json,source_policy_json,nonce,created_at_ms ON project_creations BEGIN
 SELECT RAISE(ABORT,'Project creation intent is immutable');
END;
CREATE TRIGGER project_creation_manifest_immutable BEFORE UPDATE OF template_manifest_json,template_digest ON project_creations
WHEN OLD.template_digest IS NOT NULL BEGIN SELECT RAISE(ABORT,'Template manifest is immutable'); END;
CREATE TRIGGER project_creation_step_immutable BEFORE UPDATE OF creation_id,step_id,nonce,request_digest ON project_creation_steps BEGIN
 SELECT RAISE(ABORT,'Project creation step is immutable');
END;

CREATE TRIGGER project_creation_retained BEFORE DELETE ON project_creations BEGIN SELECT RAISE(ABORT,'Project creation receipts are retained'); END;
CREATE TRIGGER project_creation_step_retained BEFORE DELETE ON project_creation_steps BEGIN SELECT RAISE(ABORT,'Project creation steps are retained'); END;
CREATE TRIGGER project_creation_transition BEFORE UPDATE OF state ON project_creations
WHEN OLD.state <> 'running' AND NEW.state <> OLD.state BEGIN SELECT RAISE(ABORT,'Project creation cannot be restarted'); END;
CREATE TRIGGER project_creation_step_transition BEFORE UPDATE OF state ON project_creation_steps
WHEN OLD.state = 'completed' AND NEW.state <> OLD.state BEGIN SELECT RAISE(ABORT,'Project creation step cannot be replayed'); END;

-- Readiness is a one-way bootstrap latch. Pause/retirement uses status, never a new hold.
CREATE TRIGGER project_ready_monotone BEFORE UPDATE OF ready ON projects
WHEN OLD.ready=1 AND NEW.ready<>1 BEGIN SELECT RAISE(ABORT,'Project readiness cannot be reset'); END;
` },
  { name: '0036_project_io', sql: `-- Root-only project operations. No credential, arbitrary application SQL or secret payload is stored.
CREATE TABLE project_io_operations (
  operation_id TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  capability_hash TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  target_name TEXT NOT NULL,
  permission TEXT NOT NULL CHECK (permission IN ('code.edit','code.release','services.manage','services.defaults')),
  source_key TEXT NOT NULL,
  source_generation INTEGER NOT NULL,
  provider_generation TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  credential_key TEXT NOT NULL,
  original_proof TEXT NOT NULL CHECK (json_valid(original_proof)),
  source_policy TEXT CHECK (source_policy IS NULL OR json_valid(source_policy)),
  credential_end_ms INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active','uncertain','completed')),
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX project_io_project_state ON project_io_operations(project_id,state,target_name);
CREATE TABLE project_io_steps (
  operation_id TEXT NOT NULL REFERENCES project_io_operations(operation_id),
  step_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('claimed','confirmed','uncertain')),
  started_at_ms INTEGER NOT NULL,
  result_status INTEGER,
  PRIMARY KEY(operation_id,step_id)
);
CREATE TRIGGER project_io_operation_identity BEFORE UPDATE OF
  nonce,capability_hash,project_id,target_name,permission,source_key,source_generation,provider_generation,
  payload_digest,credential_key,original_proof,source_policy,credential_end_ms,created_at_ms
ON project_io_operations BEGIN SELECT RAISE(ABORT,'project I/O identity is immutable'); END;
CREATE TRIGGER project_io_step_identity BEFORE UPDATE OF nonce,request_digest,started_at_ms
ON project_io_steps BEGIN SELECT RAISE(ABORT,'project I/O step is immutable'); END;

-- A pending permission-defining publish blocks every attached consumer, not only its publisher.
CREATE TABLE project_io_catalogues (
  operation_id TEXT PRIMARY KEY REFERENCES project_io_operations(operation_id),
  brand TEXT,
  authority_json TEXT NOT NULL CHECK(json_valid(authority_json)),
  deadline_ms INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','uncertain','completed'))
);
CREATE TABLE project_io_catalogue_projects (
  operation_id TEXT NOT NULL REFERENCES project_io_catalogues(operation_id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  source_key TEXT,
  previous_generation INTEGER NOT NULL,
  next_generation INTEGER NOT NULL,
  PRIMARY KEY(operation_id,project_id),
  CHECK(next_generation=previous_generation+1)
);
CREATE INDEX project_io_catalogue_project ON project_io_catalogue_projects(project_id,operation_id);
CREATE TABLE project_io_assert(required INTEGER NOT NULL);
-- No consumer can enter/leave an unsettled publish's affected set.
CREATE TRIGGER project_io_attachment_insert BEFORE INSERT ON palette_attachments
WHEN EXISTS(SELECT 1 FROM project_io_catalogues t WHERE t.brand=NEW.brand AND t.state<>'completed')
BEGIN SELECT RAISE(ABORT,'palette publication pending'); END;
CREATE TRIGGER project_io_attachment_delete BEFORE DELETE ON palette_attachments
WHEN EXISTS(SELECT 1 FROM project_io_catalogues t WHERE t.brand=OLD.brand AND t.state<>'completed')
BEGIN SELECT RAISE(ABORT,'palette publication pending'); END;
CREATE TRIGGER project_io_attachment_update BEFORE UPDATE ON palette_attachments
WHEN EXISTS(SELECT 1 FROM project_io_catalogues t WHERE t.brand IN(OLD.brand,NEW.brand) AND t.state<>'completed')
BEGIN SELECT RAISE(ABORT,'palette publication pending'); END;
CREATE TABLE project_io_palette_ensures (
  operation_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  brand TEXT NOT NULL,
  credential_key TEXT NOT NULL,
  source_key TEXT,
  previous_generation INTEGER NOT NULL,
  next_generation INTEGER,
  authority_json TEXT NOT NULL CHECK(json_valid(authority_json)),
  created_at_ms INTEGER NOT NULL
);
CREATE TRIGGER project_io_palette_ensure AFTER INSERT ON project_io_palette_ensures BEGIN
  INSERT INTO tile_palettes(brand,project_id,created_at) VALUES(NEW.brand,NEW.project_id,NEW.created_at_ms)
    ON CONFLICT(brand) DO NOTHING;
  INSERT INTO project_io_assert(required) SELECT NULL WHERE NOT EXISTS(SELECT 1 FROM tile_palettes WHERE brand=NEW.brand AND project_id=NEW.project_id);
  INSERT INTO palette_attachments(project_id,brand,attached_at) VALUES(NEW.project_id,NEW.brand,NEW.created_at_ms)
    ON CONFLICT(project_id,brand) DO NOTHING;
  UPDATE project_io_palette_ensures SET next_generation=(SELECT source_generation FROM project_resource_catalogues WHERE project_id=NEW.project_id)
    WHERE operation_id=NEW.operation_id;
  INSERT INTO project_io_assert(required) SELECT NULL WHERE NOT EXISTS(SELECT 1 FROM project_io_palette_ensures WHERE operation_id=NEW.operation_id
    AND next_generation IN(previous_generation,previous_generation+1));
END;

CREATE TABLE project_io_configuration_steps (
  operation_id TEXT NOT NULL REFERENCES project_io_operations(operation_id),
  step_id TEXT NOT NULL,
  previous_generation INTEGER NOT NULL,
  next_generation INTEGER NOT NULL,
  PRIMARY KEY(operation_id,step_id),
  CHECK(next_generation IN(previous_generation,previous_generation+1))
);
CREATE TRIGGER project_io_operations_retained BEFORE DELETE ON project_io_operations BEGIN SELECT RAISE(ABORT,'Project I/O history is retained'); END;
CREATE TRIGGER project_io_steps_retained BEFORE DELETE ON project_io_steps BEGIN SELECT RAISE(ABORT,'Project I/O history is retained'); END;
CREATE TRIGGER project_io_catalogues_retained BEFORE DELETE ON project_io_catalogues BEGIN SELECT RAISE(ABORT,'Project I/O history is retained'); END;
CREATE TRIGGER project_io_catalogue_projects_retained BEFORE DELETE ON project_io_catalogue_projects BEGIN SELECT RAISE(ABORT,'Project I/O history is retained'); END;
CREATE TRIGGER project_io_palette_ensures_retained BEFORE DELETE ON project_io_palette_ensures BEGIN SELECT RAISE(ABORT,'Project I/O history is retained'); END;
CREATE TRIGGER project_io_configuration_steps_retained BEFORE DELETE ON project_io_configuration_steps BEGIN SELECT RAISE(ABORT,'Project I/O history is retained'); END;
` },
  { name: '0037_project_retirements', sql: `-- Root-only nondestructive retirement. The existing deleting status is terminal only with this tombstone.
CREATE TABLE project_retirements (
 project_id TEXT PRIMARY KEY REFERENCES projects(id),
 retirement_id TEXT NOT NULL UNIQUE,
 nonce TEXT NOT NULL UNIQUE,
 person_id TEXT NOT NULL REFERENCES users(id),
 credential_key TEXT NOT NULL,
 original_proof TEXT NOT NULL CHECK(json_valid(original_proof)),
 authority_json TEXT NOT NULL CHECK(json_valid(authority_json)),
 request_digest TEXT NOT NULL,
 descriptor_json TEXT NOT NULL CHECK(json_valid(descriptor_json)),
 subdomain TEXT NOT NULL,
 namespace TEXT NOT NULL,
 retired_at_ms INTEGER NOT NULL
);
CREATE INDEX project_retirements_actor ON project_retirements(person_id,retired_at_ms);
CREATE TRIGGER project_retirements_immutable BEFORE UPDATE ON project_retirements BEGIN SELECT RAISE(ABORT,'Project retirement is immutable'); END;
CREATE TRIGGER project_retirements_retained BEFORE DELETE ON project_retirements BEGIN SELECT RAISE(ABORT,'Project retirement is retained'); END;
CREATE TRIGGER project_retired_no_restore BEFORE UPDATE OF status ON projects
WHEN EXISTS(SELECT 1 FROM project_retirements WHERE project_id=OLD.id) AND NEW.status<>'deleting'
BEGIN SELECT RAISE(ABORT,'Retired project cannot be restored'); END;
CREATE TRIGGER project_retired_no_rebind BEFORE UPDATE OF id,subdomain,namespace,storage_bucket,storage_prefix,mode,public_origin ON projects
WHEN EXISTS(SELECT 1 FROM project_retirements WHERE project_id=OLD.id)
 AND (NEW.id IS NOT OLD.id OR NEW.subdomain IS NOT OLD.subdomain OR NEW.namespace IS NOT OLD.namespace
 OR NEW.storage_bucket IS NOT OLD.storage_bucket OR NEW.storage_prefix IS NOT OLD.storage_prefix
 OR NEW.mode IS NOT OLD.mode OR NEW.public_origin IS NOT OLD.public_origin)
BEGIN SELECT RAISE(ABORT,'Retired project address and storage are retained'); END;
CREATE TRIGGER project_retired_no_delete BEFORE DELETE ON projects
WHEN EXISTS(SELECT 1 FROM project_retirements WHERE project_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'Retired project is retained'); END;
CREATE TRIGGER project_retirement_commit AFTER INSERT ON project_retirements BEGIN
 UPDATE projects SET status='deleting' WHERE id=NEW.project_id AND status='active' AND ready=1;
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'Retirement requires an active ready project') END;
 -- Same original authority after the status/source-generation transition, in this transaction.
 SELECT CASE WHEN NOT EXISTS (
WITH RECURSIVE
input(authority, intent, nonce, credential_key) AS (SELECT NEW.authority_json,json_object('projectId',NEW.project_id),NEW.nonce,NEW.credential_key),
clock(now_ms) AS (SELECT (CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))),
chain AS (
  SELECT g.*, 0 AS depth, json_array(g.id) AS visited FROM identity_grants g, input i
    WHERE g.id = json_extract(i.authority, '$.proof.grantId')
  UNION ALL
  SELECT p.*, c.depth + 1, json_insert(c.visited, '$[#]', p.id) FROM identity_grants p JOIN chain c ON p.id = c.parent_id
    WHERE c.depth < 8 AND NOT EXISTS (SELECT 1 FROM json_each(c.visited) WHERE value = p.id)
)
 SELECT 1 FROM input i,clock t JOIN projects p ON p.id=NEW.project_id
 JOIN project_resource_catalogues c ON c.project_id=p.id JOIN project_access_versions v ON v.project_id=p.id
 JOIN identity_sessions s ON s.id=json_extract(i.authority,'$.proof.sessionId')
 WHERE p.ready=1 AND p.mode='shared' AND p.subdomain=NEW.subdomain AND COALESCE(p.namespace,p.subdomain)=NEW.namespace
 AND p.storage_bucket IS json_extract(NEW.descriptor_json,'$.storage.bucket')
 AND p.storage_prefix=json_extract(NEW.descriptor_json,'$.storage.prefix')
 AND json_extract(i.authority,'$.sourcePolicy.slot')='platform'
 AND EXISTS(SELECT 1 FROM identities human WHERE human.user_id=NEW.person_id AND human.subject IS NOT NULL)
 AND (1=1  AND (json_type(i.authority, '$.sourcePolicy') IS NULL OR EXISTS (
 SELECT 1 FROM root_source_deployments d JOIN root_source_pins pin ON pin.deployment_id = d.deployment_id
 WHERE d.deployment_id = json_extract(i.authority, '$.sourcePolicy.deploymentId')
 AND d.revision = json_extract(i.authority, '$.sourcePolicy.revision') AND d.enabled = 1
 AND pin.slot = json_extract(i.authority, '$.sourcePolicy.slot')
 AND pin.pin_id = json_extract(i.authority, '$.sourcePolicy.pinId') AND pin.enabled = 1))
 AND NOT EXISTS(SELECT 1 FROM project_io_catalogues transition WHERE transition.state<>'completed' AND (transition.brand IS NULL OR EXISTS(SELECT 1 FROM project_io_catalogue_projects affected WHERE affected.operation_id=transition.operation_id AND affected.project_id=p.id) OR EXISTS(SELECT 1 FROM palette_attachments attachment WHERE attachment.project_id=p.id AND attachment.brand=transition.brand))) AND p.status = 'deleting'
 AND c.source_key = json_extract(i.authority, '$.catalogue.sourceKey')
 AND c.source_generation = json_extract(i.authority, '$.catalogue.sourceGeneration') + 1
 AND c.revision = json_extract(i.authority, '$.catalogue.revision')
 AND c.operations_hash IS NULL AND c.operations_json IS NULL

 AND v.revision = json_extract(i.authority, '$.accessRevision')
 AND json_extract(i.authority, '$.checkedAtMs') <= t.now_ms
 AND json_extract(i.authority, '$.sourceDeadlineMs') > t.now_ms
 AND (json_extract(i.authority, '$.cacheable') = 0 OR json_extract(i.authority, '$.decisionDeadlineMs') > t.now_ms)
 AND json_extract(i.authority, '$.proof.expiresAt') * 1000 > t.now_ms
 AND s.person_id = json_extract(i.authority, '$.proof.personId') AND s.revoked_at IS NULL
 AND s.created_at <= json_extract(i.authority, '$.proof.issuedAt') AND s.expires_at * 1000 > t.now_ms
 AND s.expires_at >= json_extract(i.authority, '$.proof.expiresAt')) AND (1=1  AND ((json_extract(i.authority, '$.proof.kind') = 'session' AND s.kind = 'session' AND s.grant_id IS NULL)
   OR (json_extract(i.authority, '$.proof.kind') IN ('program', 'delegated')
     AND (json_extract(i.authority, '$.proof.kind') <> 'program' OR (s.kind = 'program' AND s.grant_id = json_extract(i.authority, '$.proof.grantId')))
     AND EXISTS (SELECT 1 FROM chain g WHERE g.depth = 0 AND g.kind = json_extract(i.authority, '$.proof.kind')
       AND g.audience = json_extract(i.authority, '$.proof.audience') AND g.parent_token_id IS json_extract(i.authority, '$.proof.parentTokenId'))
     AND NOT EXISTS (SELECT 1 FROM chain g WHERE g.person_id <> s.person_id OR g.session_id <> s.id OR g.revoked_at IS NOT NULL
       OR g.expires_at * 1000 <= t.now_ms OR g.expires_at < json_extract(i.authority, '$.proof.expiresAt')
       OR g.issued_at > json_extract(i.authority, '$.proof.issuedAt') OR g.expires_at > s.expires_at)
     AND EXISTS (SELECT 1 FROM chain root WHERE root.parent_id IS NULL
       AND ((s.kind = 'program' AND root.kind = 'program' AND root.id = s.grant_id) OR (s.kind = 'session' AND root.kind = 'delegated')))))) AND (1=1
 AND NOT EXISTS(SELECT 1 FROM resource_ownership r WHERE r.project_id IN (SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id) AND r.active_operation_id IS NOT NULL)
 AND NOT EXISTS(SELECT 1 FROM resource_mutations m WHERE m.project_id IN (SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id) AND m.state IN ('reserved','uncertain'))
 AND NOT EXISTS(SELECT 1 FROM resource_execution e JOIN resource_mutations m ON m.operation_id=e.operation_id WHERE m.project_id IN (SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id) AND e.state IN ('owned','uncertain'))
 AND NOT EXISTS(SELECT 1 FROM resource_initializations x WHERE x.project_id IN (SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id) AND x.state='pending')
 AND NOT EXISTS(SELECT 1 FROM project_creations creation WHERE creation.state<>'completed' AND (creation.project_id IN (SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id) OR creation.template_project_id IN (SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id)))
 AND NOT EXISTS(SELECT 1 FROM projects candidate WHERE candidate.id IN (SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id) AND NOT(1=1  AND NOT EXISTS(SELECT 1 FROM project_io_operations io WHERE io.project_id=candidate.id AND io.state<>'completed') AND NOT EXISTS(SELECT 1 FROM project_io_catalogues transition WHERE transition.state<>'completed' AND (transition.brand IS NULL OR EXISTS(SELECT 1 FROM project_io_catalogue_projects affected WHERE affected.operation_id=transition.operation_id AND affected.project_id=candidate.id) OR EXISTS(SELECT 1 FROM palette_attachments attachment WHERE attachment.project_id=candidate.id AND attachment.brand=transition.brand))))))
 ) THEN RAISE(ABORT,'Retirement authority changed') END;
END;
` },
  { name: '0038_service_technical_io', sql: `-- Root-only technical HMAC intents. These are never human sessions/grants.
CREATE TABLE service_technical_attempts (
 proof_digest TEXT PRIMARY KEY,
 consumer_project_id TEXT REFERENCES projects(id),
 consumer_source_key TEXT,
 consumer_generation INTEGER,
 publisher_project_id TEXT REFERENCES projects(id),
 publisher_source_key TEXT,
 publisher_generation INTEGER,
 consumer_origin TEXT NOT NULL,
 publisher_origin TEXT NOT NULL,
 brand TEXT NOT NULL,
 version TEXT NOT NULL,
 grant_json TEXT NOT NULL CHECK(json_valid(grant_json)),
 expires_at_ms INTEGER NOT NULL,
 state TEXT NOT NULL CHECK(state IN('active','uncertain','completed')),
 publisher_state TEXT NOT NULL CHECK(publisher_state IN('none','claimed','completed','uncertain')),
 installation_id TEXT,
 CHECK(consumer_project_id IS NOT NULL OR publisher_project_id IS NOT NULL),
 CHECK((consumer_project_id IS NULL AND consumer_source_key IS NULL AND consumer_generation IS NULL) OR (consumer_project_id IS NOT NULL AND consumer_source_key IS NOT NULL AND consumer_generation IS NOT NULL)),
 CHECK((publisher_project_id IS NULL AND publisher_source_key IS NULL AND publisher_generation IS NULL) OR (publisher_project_id IS NOT NULL AND publisher_source_key IS NOT NULL AND publisher_generation IS NOT NULL))
);
CREATE INDEX service_technical_consumer ON service_technical_attempts(consumer_project_id,state);
CREATE INDEX service_technical_publisher ON service_technical_attempts(publisher_project_id,state);
CREATE UNIQUE INDEX service_technical_pending_pair ON service_technical_attempts(consumer_origin,publisher_origin,brand) WHERE state<>'completed';
CREATE TRIGGER service_technical_identity BEFORE UPDATE OF proof_digest,consumer_project_id,consumer_source_key,consumer_generation,publisher_project_id,publisher_source_key,publisher_generation,consumer_origin,publisher_origin,brand,version,grant_json,expires_at_ms ON service_technical_attempts
 BEGIN SELECT RAISE(ABORT,'Technical intent is immutable'); END;
CREATE TRIGGER service_technical_retained BEFORE DELETE ON service_technical_attempts
 BEGIN SELECT RAISE(ABORT,'Technical intent history is retained'); END;
CREATE TRIGGER service_technical_terminal BEFORE UPDATE OF state ON service_technical_attempts
 WHEN OLD.state<>'active' AND NEW.state<>OLD.state BEGIN SELECT RAISE(ABORT,'Technical intent cannot restart'); END;
CREATE TRIGGER service_technical_publisher_terminal BEFORE UPDATE OF publisher_state ON service_technical_attempts
 WHEN NEW.publisher_state<>OLD.publisher_state AND NOT(
 (OLD.publisher_state='none' AND NEW.publisher_state='claimed') OR
 (OLD.publisher_state='claimed' AND NEW.publisher_state IN('completed','uncertain')))
 BEGIN SELECT RAISE(ABORT,'Technical publisher claim cannot restart'); END;
CREATE TRIGGER service_technical_retirement BEFORE UPDATE OF status ON projects
 WHEN NEW.status='deleting' AND OLD.status<>'deleting' BEGIN
 SELECT CASE WHEN EXISTS(SELECT 1 FROM service_technical_attempts t WHERE t.state<>'completed'
 AND (t.consumer_project_id IN(SELECT OLD.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=OLD.id)
 OR t.publisher_project_id IN(SELECT OLD.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=OLD.id)))
 THEN RAISE(ABORT,'Technical service I/O is pending') END;
END;
CREATE TRIGGER service_technical_source BEFORE UPDATE OF source_key,source_generation ON project_resource_catalogues
 WHEN (NEW.source_key IS NOT OLD.source_key OR NEW.source_generation<>OLD.source_generation)
 AND EXISTS(SELECT 1 FROM service_technical_attempts t WHERE t.state<>'completed'
 AND (t.consumer_project_id=OLD.project_id OR t.publisher_project_id=OLD.project_id))
 BEGIN SELECT RAISE(ABORT,'Technical source is busy'); END;
` },
  { name: '0039_media_storage_bindings', sql: `-- Root-managed physical media storage is a lifetime project fact, not a catalogue epoch.
CREATE TABLE project_media_storage_bindings (
 project_id TEXT PRIMARY KEY REFERENCES projects(id),
 binding_id TEXT NOT NULL UNIQUE,
 profile_id TEXT NOT NULL,
 physical_fingerprint TEXT NOT NULL CHECK(length(physical_fingerprint)=64),
 endpoint TEXT NOT NULL,
 private_bucket TEXT NOT NULL,
 private_prefix TEXT NOT NULL CHECK(private_prefix<>''),
 public_bucket TEXT NOT NULL,
 public_prefix TEXT NOT NULL CHECK(public_prefix<>''),
 public_base TEXT NOT NULL,
 created_at_ms INTEGER NOT NULL,
 CHECK(private_bucket<>public_bucket)
);
CREATE TRIGGER media_storage_binding_immutable BEFORE UPDATE ON project_media_storage_bindings BEGIN
 SELECT RAISE(ABORT,'Media physical binding cannot change');
END;
CREATE TRIGGER media_storage_binding_retained BEFORE DELETE ON project_media_storage_bindings BEGIN
 SELECT RAISE(ABORT,'Media physical binding is retained');
END;
CREATE TRIGGER media_ticket_known_storage BEFORE INSERT ON media_upload_tickets
 WHEN NOT EXISTS(SELECT 1 FROM project_media_storage_bindings b WHERE b.project_id=NEW.project_id) BEGIN
 SELECT RAISE(ABORT,'Media requires a known physical binding');
END;
` },
  { name: '0040_origin_source_policy', sql: `-- Origin-based trust policy (trust-by-origin operator store + module name) and cleanup of stuck ui-smoke-1120* stage creations.
INSERT OR IGNORE INTO root_source_deployments (deployment_id, revision, enabled)
VALUES ('origin-policy-v1', 1, 1);

INSERT OR IGNORE INTO root_source_pins (deployment_id, slot, pin_id, module_id, path, provider, integrity, source_url, enabled)
VALUES
  ('origin-policy-v1', 'content',  '0000000000000000000000000000000000000000000000000000000000000001', 'origin:content',  'modules/origin/content.js',  NULL, 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'https://origin-policy.invalid/content',  1),
  ('origin-policy-v1', 'personal', '0000000000000000000000000000000000000000000000000000000000000002', 'origin:personal', 'modules/origin/personal.js', NULL, 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'https://origin-policy.invalid/personal', 1),
  ('origin-policy-v1', 'platform', '0000000000000000000000000000000000000000000000000000000000000003', 'origin:platform', 'modules/origin/platform.js', NULL, 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'https://origin-policy.invalid/platform', 1);

DROP TRIGGER IF EXISTS project_creation_step_retained;
DROP TRIGGER IF EXISTS project_creation_retained;
DELETE FROM project_creation_steps
WHERE creation_id IN (
  SELECT id FROM project_creations
  WHERE state <> 'completed' AND json_extract(project_json, '$.subdomain') LIKE 'ui-smoke-1120%'
);
DELETE FROM project_creations
WHERE state <> 'completed' AND json_extract(project_json, '$.subdomain') LIKE 'ui-smoke-1120%';
CREATE TRIGGER project_creation_retained BEFORE DELETE ON project_creations BEGIN SELECT RAISE(ABORT,'Project creation receipts are retained'); END;
CREATE TRIGGER project_creation_step_retained BEFORE DELETE ON project_creation_steps BEGIN SELECT RAISE(ABORT,'Project creation steps are retained'); END;

UPDATE projects SET status = 'deleted'
WHERE ready = 0 AND subdomain LIKE 'ui-smoke-1120%' AND status <> 'deleted';
` },
  { name: '0041_cleanup_stuck_service_io', sql: `-- Close orphaned active default-service I/O operations that completed without unconfirmed steps
-- prior to connectDefaults deduplication and clean finish handling.
UPDATE project_io_operations
SET state = 'completed'
WHERE state = 'active'
  AND target_name = 'services'
  AND permission = 'services.defaults'
  AND NOT EXISTS (
    SELECT 1 FROM project_io_steps s
    WHERE s.operation_id = project_io_operations.operation_id
      AND s.state <> 'confirmed'
  );
` },
  { name: '0042_cleanup_stuck_ghp_mutations', sql: `-- Clear two stuck ghp stage content mutations left open before request-scoped catalogue
-- reuse and clock-skew tolerance fixes (no-op on environments without these operation IDs).
UPDATE resource_mutations
SET state = 'cancelled',
    result_json = '{"applied":false}',
    recovery_evidence = 'Operator migration 0042: cleared stuck mutation before clock-skew/snapshot fix'
WHERE operation_id IN (
  'b8a21c10-5a9f-49c0-95a5-398aea9397ac',
  '001744f2-792e-4b0a-8268-576f4bc77903'
)
  AND state IN ('reserved', 'uncertain');

UPDATE resource_initializations
SET state = 'aborted'
WHERE operation_id IN (
  'b8a21c10-5a9f-49c0-95a5-398aea9397ac',
  '001744f2-792e-4b0a-8268-576f4bc77903'
)
  AND state = 'pending'
  AND NOT EXISTS (
    SELECT 1 FROM media_upload_tickets t
    WHERE t.issue_operation_id = resource_initializations.operation_id
  );

UPDATE resource_ownership
SET state = 'tombstone',
    scope_id = NULL,
    access_version = access_version + 1,
    active_operation_id = NULL
WHERE active_operation_id IN (
  'b8a21c10-5a9f-49c0-95a5-398aea9397ac',
  '001744f2-792e-4b0a-8268-576f4bc77903'
)
  AND EXISTS (
    SELECT 1 FROM resource_mutations m
    WHERE m.operation_id = resource_ownership.active_operation_id
      AND m.state = 'cancelled'
      AND m.operation = 'save'
  )
  AND EXISTS (
    SELECT 1 FROM resource_initializations x
    WHERE x.project_id = resource_ownership.project_id
      AND x.resource_id = resource_ownership.resource_id
      AND x.operation_id = resource_ownership.active_operation_id
      AND x.state = 'aborted'
  );

UPDATE resource_ownership
SET active_operation_id = NULL
WHERE active_operation_id IN (
  'b8a21c10-5a9f-49c0-95a5-398aea9397ac',
  '001744f2-792e-4b0a-8268-576f4bc77903'
);

DELETE FROM resource_projection_locks
WHERE operation_id IN (
  'b8a21c10-5a9f-49c0-95a5-398aea9397ac',
  '001744f2-792e-4b0a-8268-576f4bc77903'
);

DELETE FROM resource_lookup_locks
WHERE operation_id IN (
  'b8a21c10-5a9f-49c0-95a5-398aea9397ac',
  '001744f2-792e-4b0a-8268-576f4bc77903'
);

UPDATE resource_execution
SET state = 'finished'
WHERE operation_id IN (
  'b8a21c10-5a9f-49c0-95a5-398aea9397ac',
  '001744f2-792e-4b0a-8268-576f4bc77903'
)
  AND state <> 'finished';
` },
  { name: '0043_content_manifests', sql: `-- Content manifest control plane: immutable blob pointers, atomic SQLite CAS, and lock-free preview leases.
CREATE TABLE project_content_heads (
  project_id TEXT PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  generation TEXT NOT NULL DEFAULT '',
  config_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config_json)),
  icon_tag TEXT,
  icon_type TEXT,
  synced_revision INTEGER NOT NULL DEFAULT 0 CHECK (synced_revision >= 0),
  manifest_etag TEXT,
  updated_at_ms INTEGER NOT NULL DEFAULT 0,
  CHECK ((icon_tag IS NULL AND icon_type IS NULL) OR (icon_tag IS NOT NULL AND icon_type IS NOT NULL AND icon_tag <> '' AND icon_type <> ''))
);

CREATE TABLE project_content_entities (
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('pages', 'prefabs')),
  name TEXT NOT NULL,
  live_rev INTEGER CHECK (live_rev IS NULL OR live_rev > 0),
  next_rev INTEGER NOT NULL DEFAULT 1 CHECK (next_rev > 0),
  locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
  type TEXT CHECK (type IS NULL OR type IN ('page', 'unit')),
  endpoint TEXT CHECK (endpoint IS NULL OR endpoint IN ('handler', 'action')),
  names_json TEXT CHECK (names_json IS NULL OR json_valid(names_json)),
  deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
  PRIMARY KEY (project_id, resource_id),
  FOREIGN KEY (project_id, resource_id) REFERENCES resource_ownership (project_id, resource_id)
);

CREATE INDEX project_content_entities_lookup ON project_content_entities (project_id, kind, name, deleted);
CREATE UNIQUE INDEX project_content_entities_active_name ON project_content_entities (project_id, kind, name) WHERE deleted = 0;

CREATE TABLE project_content_versions (
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  rev INTEGER NOT NULL CHECK (rev > 0),
  status TEXT NOT NULL CHECK (status IN ('published', 'archived')),
  blob_key TEXT NOT NULL,
  blob_sha256 TEXT NOT NULL,
  pattern TEXT,
  roots_entry_json TEXT CHECK (roots_entry_json IS NULL OR json_valid(roots_entry_json)),
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (project_id, resource_id, rev),
  FOREIGN KEY (project_id, resource_id) REFERENCES project_content_entities (project_id, resource_id)
);

CREATE TABLE project_content_drafts (
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  draft_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq > 0),
  base_rev INTEGER CHECK (base_rev IS NULL OR base_rev > 0),
  blob_key TEXT NOT NULL,
  blob_sha256 TEXT NOT NULL,
  created_at TEXT,
  title TEXT,
  pattern TEXT,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (project_id, resource_id, draft_id),
  FOREIGN KEY (project_id, resource_id) REFERENCES project_content_entities (project_id, resource_id)
);

CREATE TABLE project_content_gone (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  pattern TEXT NOT NULL,
  PRIMARY KEY (project_id, pattern)
);

-- Allow lock-free direct move/delete transitions for content entities backed by project_content_entities,
-- while preserving the mutation-backed transition guard for legacy lock-managed resources.
DROP TRIGGER resource_ownership_transition;
CREATE TRIGGER resource_ownership_transition BEFORE UPDATE OF lookup_key, scope_id, access_version, state ON resource_ownership
WHEN (NEW.lookup_key IS NOT OLD.lookup_key OR NEW.scope_id IS NOT OLD.scope_id
  OR NEW.access_version IS NOT OLD.access_version OR NEW.state IS NOT OLD.state)
  AND NOT EXISTS (
    SELECT 1 FROM resource_mutations m WHERE m.operation_id = OLD.active_operation_id
      AND m.project_id = OLD.project_id AND m.resource_id = OLD.resource_id AND m.incarnation = OLD.incarnation
      AND m.access_version = OLD.access_version
      AND ((m.state = 'completed' AND ((m.operation = 'move' AND NEW.state = 'live' AND NEW.access_version = OLD.access_version + 1
        AND NEW.lookup_key = json_extract(m.intent_json, '$.move.lookupKey') AND NEW.scope_id = json_extract(m.intent_json, '$.move.scopeId'))
        OR (m.operation = 'delete' AND NEW.state = 'tombstone' AND NEW.scope_id IS NULL
          AND NEW.lookup_key = OLD.lookup_key AND NEW.access_version = OLD.access_version + 1)))
        OR (m.state = 'cancelled' AND m.operation = 'save' AND NEW.state = 'tombstone' AND NEW.scope_id IS NULL
          AND NEW.lookup_key = OLD.lookup_key AND NEW.access_version = OLD.access_version + 1
          AND EXISTS (SELECT 1 FROM resource_initializations x WHERE x.project_id = m.project_id AND x.resource_id = m.resource_id
            AND x.operation_id = m.operation_id AND x.state = 'aborted')))
  )
  AND NOT (
    OLD.active_operation_id IS NULL AND NEW.active_operation_id IS NULL
    AND OLD.state = 'live' AND OLD.kind IN ('pages', 'prefabs')
    AND NEW.access_version = OLD.access_version + 1
    AND EXISTS (
      SELECT 1 FROM project_content_entities e
      WHERE e.project_id = OLD.project_id AND e.resource_id = OLD.resource_id AND e.kind = OLD.kind
        AND ((NEW.state = 'live' AND NEW.scope_id IS NOT NULL AND e.deleted = 0 AND NEW.lookup_key = e.kind || '/' || e.name)
          OR (NEW.state = 'tombstone' AND NEW.scope_id IS NULL AND NEW.lookup_key = OLD.lookup_key AND e.deleted = 1))
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'resource ownership requires a completing mutation');
END;

-- Decouple media_preview_leases from resource_mutations so preview sharing never locks a page.
CREATE TABLE media_preview_leases_v2 (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  operation_id TEXT,
  preview_token TEXT NOT NULL,
  assets_json TEXT NOT NULL CHECK (json_valid(assets_json)),
  expires_at_ms INTEGER NOT NULL
);
INSERT INTO media_preview_leases_v2 (id, project_id, operation_id, preview_token, assets_json, expires_at_ms)
  SELECT id, project_id, operation_id, preview_token, assets_json, expires_at_ms FROM media_preview_leases;
DROP TABLE media_preview_leases;
ALTER TABLE media_preview_leases_v2 RENAME TO media_preview_leases;
CREATE TRIGGER media_preview_lease_immutable BEFORE UPDATE ON media_preview_leases BEGIN
  SELECT RAISE(ABORT, 'media preview lease is immutable');
END;
` },
  {
    name: '0044_retire_resource_locks',
    sql: `-- Retire the 7 resource lock/execution tables and 2 legacy media staging tables.
-- All content, media, and project-memory writes now use lock-free single-statement SQLite CAS.
CREATE TABLE _m0044_resource_ownership AS
  SELECT project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state
  FROM resource_ownership;
CREATE TABLE _m0044_project_content_entities AS
  SELECT project_id, resource_id, kind, name, live_rev, next_rev, locked, type, endpoint, names_json, deleted
  FROM project_content_entities;
CREATE TABLE _m0044_project_content_versions AS
  SELECT project_id, resource_id, rev, status, blob_key, blob_sha256, pattern, roots_entry_json, created_at_ms
  FROM project_content_versions;
CREATE TABLE _m0044_project_content_drafts AS
  SELECT project_id, resource_id, draft_id, seq, base_rev, blob_key, blob_sha256, created_at, title, pattern, updated_at_ms
  FROM project_content_drafts;
CREATE TABLE _m0044_media_upload_tickets AS
  SELECT ticket_digest, project_id, resource_id, incarnation, scope_id, access_version, owner_person_id, owner_proof_digest,
    continuation_json, source_key, source_generation, command_digest, expected_sha256, size, content_type,
    staging_key, final_key, issue_operation_id, publish_operation_id, expires_at_ms
  FROM media_upload_tickets;
CREATE TABLE _m0044_media_saved_resources AS
  SELECT project_id, resource_id, incarnation, completion_operation_id, source_key, source_generation,
    saved_key, saved_version, sha256, size, content_type, md5, final_key
  FROM media_saved_resources;
CREATE TABLE _m0044_media_resource_publications AS
  SELECT project_id, resource_id, incarnation, operation_id, copy_digest, public_url, public_version, request_digest, state
  FROM media_resource_publications;

-- Clear mutual FK cycle (resource_ownership.active_operation_id -> resource_mutations) before bottom-up drops.
UPDATE resource_ownership SET active_operation_id = NULL WHERE active_operation_id IS NOT NULL;

DROP TRIGGER IF EXISTS project_retirement_commit;

DROP TABLE project_content_drafts;
DROP TABLE project_content_versions;
DROP TABLE project_content_entities;
DROP TABLE media_resource_publications;
DROP TABLE media_saved_resources;
DROP TABLE media_resource_completions;
DROP TABLE media_upload_publications;
DROP TABLE media_upload_tickets;
DROP TABLE resource_execution_steps;
DROP TABLE resource_content_plans;
DROP TABLE resource_execution;
DROP TABLE resource_projection_locks;
DROP TABLE resource_lookup_locks;
DROP TABLE resource_initializations;
DROP TABLE resource_mutations;
DROP TABLE resource_ownership;

CREATE TABLE resource_ownership (
  project_id TEXT NOT NULL REFERENCES projects (id),
  resource_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  lookup_key TEXT NOT NULL,
  incarnation TEXT NOT NULL,
  scope_id TEXT,
  access_version INTEGER NOT NULL CHECK (access_version > 0 AND access_version <= 9007199254740991),
  state TEXT NOT NULL CHECK (state IN ('live', 'tombstone')),
  PRIMARY KEY (project_id, resource_id),
  UNIQUE (project_id, incarnation),
  FOREIGN KEY (project_id, scope_id) REFERENCES project_scopes (project_id, id),
  CHECK ((state = 'live' AND scope_id IS NOT NULL) OR (state = 'tombstone' AND scope_id IS NULL))
);
CREATE UNIQUE INDEX resource_active_lookup ON resource_ownership (project_id, kind, lookup_key) WHERE state = 'live';

CREATE TABLE project_content_entities (
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('pages', 'prefabs')),
  name TEXT NOT NULL,
  live_rev INTEGER CHECK (live_rev IS NULL OR live_rev > 0),
  next_rev INTEGER NOT NULL DEFAULT 1 CHECK (next_rev > 0),
  locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
  type TEXT CHECK (type IS NULL OR type IN ('page', 'unit')),
  endpoint TEXT CHECK (endpoint IS NULL OR endpoint IN ('handler', 'action')),
  names_json TEXT CHECK (names_json IS NULL OR json_valid(names_json)),
  deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
  PRIMARY KEY (project_id, resource_id),
  FOREIGN KEY (project_id, resource_id) REFERENCES resource_ownership (project_id, resource_id)
);
CREATE INDEX project_content_entities_lookup ON project_content_entities (project_id, kind, name, deleted);
CREATE UNIQUE INDEX project_content_entities_active_name ON project_content_entities (project_id, kind, name) WHERE deleted = 0;

CREATE TABLE project_content_versions (
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  rev INTEGER NOT NULL CHECK (rev > 0),
  status TEXT NOT NULL CHECK (status IN ('published', 'archived')),
  blob_key TEXT NOT NULL,
  blob_sha256 TEXT NOT NULL,
  pattern TEXT,
  roots_entry_json TEXT CHECK (roots_entry_json IS NULL OR json_valid(roots_entry_json)),
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (project_id, resource_id, rev),
  FOREIGN KEY (project_id, resource_id) REFERENCES project_content_entities (project_id, resource_id)
);

CREATE TABLE project_content_drafts (
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  draft_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq > 0),
  base_rev INTEGER CHECK (base_rev IS NULL OR base_rev > 0),
  blob_key TEXT NOT NULL,
  blob_sha256 TEXT NOT NULL,
  created_at TEXT,
  title TEXT,
  pattern TEXT,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (project_id, resource_id, draft_id),
  FOREIGN KEY (project_id, resource_id) REFERENCES project_content_entities (project_id, resource_id)
);

CREATE TABLE media_upload_tickets (
  ticket_digest TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  incarnation TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  access_version INTEGER NOT NULL CHECK (access_version > 0),
  owner_person_id TEXT NOT NULL,
  owner_proof_digest TEXT NOT NULL,
  continuation_json TEXT NOT NULL CHECK (json_valid(continuation_json)),
  source_key TEXT NOT NULL,
  source_generation INTEGER NOT NULL,
  command_digest TEXT NOT NULL,
  expected_sha256 TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size > 0 AND size <= 104857600),
  content_type TEXT NOT NULL,
  staging_key TEXT NOT NULL UNIQUE,
  final_key TEXT NOT NULL,
  issue_operation_id TEXT NOT NULL UNIQUE,
  publish_operation_id TEXT NOT NULL UNIQUE,
  expires_at_ms INTEGER NOT NULL,
  FOREIGN KEY (project_id, resource_id) REFERENCES resource_ownership (project_id, resource_id),
  UNIQUE (project_id, final_key)
);

CREATE TABLE media_saved_resources (
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  incarnation TEXT NOT NULL,
  completion_operation_id TEXT NOT NULL UNIQUE,
  source_key TEXT NOT NULL,
  source_generation INTEGER NOT NULL,
  saved_key TEXT NOT NULL,
  saved_version TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  content_type TEXT NOT NULL,
  md5 TEXT,
  final_key TEXT NOT NULL,
  PRIMARY KEY (project_id, resource_id),
  FOREIGN KEY (project_id, resource_id) REFERENCES resource_ownership (project_id, resource_id)
);

CREATE TABLE media_resource_publications (
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  incarnation TEXT NOT NULL,
  operation_id TEXT NOT NULL UNIQUE,
  copy_digest TEXT NOT NULL,
  public_url TEXT NOT NULL,
  public_version TEXT,
  request_digest TEXT,
  state TEXT NOT NULL CHECK (state IN ('sealed', 'published')),
  PRIMARY KEY (project_id, resource_id),
  FOREIGN KEY (project_id, resource_id) REFERENCES media_saved_resources (project_id, resource_id)
);

INSERT INTO resource_ownership (project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state)
  SELECT project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state
  FROM _m0044_resource_ownership;
INSERT INTO project_content_entities (project_id, resource_id, kind, name, live_rev, next_rev, locked, type, endpoint, names_json, deleted)
  SELECT project_id, resource_id, kind, name, live_rev, next_rev, locked, type, endpoint, names_json, deleted
  FROM _m0044_project_content_entities;
INSERT INTO project_content_versions (project_id, resource_id, rev, status, blob_key, blob_sha256, pattern, roots_entry_json, created_at_ms)
  SELECT project_id, resource_id, rev, status, blob_key, blob_sha256, pattern, roots_entry_json, created_at_ms
  FROM _m0044_project_content_versions;
INSERT INTO project_content_drafts (project_id, resource_id, draft_id, seq, base_rev, blob_key, blob_sha256, created_at, title, pattern, updated_at_ms)
  SELECT project_id, resource_id, draft_id, seq, base_rev, blob_key, blob_sha256, created_at, title, pattern, updated_at_ms
  FROM _m0044_project_content_drafts;
INSERT INTO media_upload_tickets (ticket_digest, project_id, resource_id, incarnation, scope_id, access_version, owner_person_id, owner_proof_digest,
    continuation_json, source_key, source_generation, command_digest, expected_sha256, size, content_type,
    staging_key, final_key, issue_operation_id, publish_operation_id, expires_at_ms)
  SELECT ticket_digest, project_id, resource_id, incarnation, scope_id, access_version, owner_person_id, owner_proof_digest,
    continuation_json, source_key, source_generation, command_digest, expected_sha256, size, content_type,
    staging_key, final_key, issue_operation_id, publish_operation_id, expires_at_ms
  FROM _m0044_media_upload_tickets;
INSERT INTO media_saved_resources (project_id, resource_id, incarnation, completion_operation_id, source_key, source_generation,
    saved_key, saved_version, sha256, size, content_type, md5, final_key)
  SELECT project_id, resource_id, incarnation, completion_operation_id, source_key, source_generation,
    saved_key, saved_version, sha256, size, content_type, md5, final_key
  FROM _m0044_media_saved_resources;
INSERT INTO media_resource_publications (project_id, resource_id, incarnation, operation_id, copy_digest, public_url, public_version, request_digest, state)
  SELECT project_id, resource_id, incarnation, operation_id, copy_digest, public_url, public_version, request_digest, state
  FROM _m0044_media_resource_publications;

DROP TABLE _m0044_media_resource_publications;
DROP TABLE _m0044_media_saved_resources;
DROP TABLE _m0044_media_upload_tickets;
DROP TABLE _m0044_project_content_drafts;
DROP TABLE _m0044_project_content_versions;
DROP TABLE _m0044_project_content_entities;
DROP TABLE _m0044_resource_ownership;

CREATE TRIGGER resource_identity_immutable BEFORE UPDATE OF project_id, resource_id, kind, incarnation ON resource_ownership BEGIN
  SELECT RAISE(ABORT, 'resource identity is immutable');
END;

CREATE TRIGGER resource_ownership_transition BEFORE UPDATE OF lookup_key, scope_id, access_version, state ON resource_ownership
WHEN (NEW.lookup_key IS NOT OLD.lookup_key OR NEW.scope_id IS NOT OLD.scope_id
  OR NEW.access_version IS NOT OLD.access_version OR NEW.state IS NOT OLD.state)
  AND NOT (
    OLD.state = 'live'
    AND NEW.access_version = OLD.access_version + 1
    AND (
      (OLD.kind IN ('pages', 'prefabs') AND EXISTS (
        SELECT 1 FROM project_content_entities e
        WHERE e.project_id = OLD.project_id AND e.resource_id = OLD.resource_id AND e.kind = OLD.kind
          AND ((NEW.state = 'live' AND NEW.scope_id IS NOT NULL AND e.deleted = 0 AND NEW.lookup_key = e.kind || '/' || e.name)
            OR (NEW.state = 'tombstone' AND NEW.scope_id IS NULL AND NEW.lookup_key = OLD.lookup_key AND e.deleted = 1))
      ))
      OR (OLD.kind IN ('project-notes', 'project-resource', 'project-journal')
        AND NEW.lookup_key = OLD.lookup_key
        AND ((NEW.state = 'live' AND NEW.scope_id IS NOT NULL)
          OR (NEW.state = 'tombstone' AND NEW.scope_id IS NULL)))
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'invalid resource ownership transition');
END;

CREATE TRIGGER media_ticket_immutable BEFORE UPDATE ON media_upload_tickets BEGIN
  SELECT RAISE(ABORT, 'media ticket is immutable');
END;

CREATE TRIGGER media_ticket_known_storage BEFORE INSERT ON media_upload_tickets
WHEN NOT EXISTS (SELECT 1 FROM project_media_storage_bindings b WHERE b.project_id = NEW.project_id)
BEGIN
  SELECT RAISE(ABORT, 'Media requires a known physical binding');
END;

CREATE TRIGGER media_saved_immutable BEFORE UPDATE ON media_saved_resources BEGIN
  SELECT RAISE(ABORT, 'saved media is immutable');
END;

CREATE TRIGGER media_resource_publication_immutable BEFORE UPDATE OF project_id, resource_id, incarnation, operation_id, copy_digest, public_url ON media_resource_publications BEGIN
  SELECT RAISE(ABORT, 'media publication plan is immutable');
END;

CREATE TRIGGER media_resource_publication_result_once BEFORE UPDATE OF public_version, request_digest ON media_resource_publications
WHEN OLD.public_version IS NOT NULL OR NEW.public_version IS NULL OR NEW.request_digest IS NULL
BEGIN
  SELECT RAISE(ABORT, 'media publication result is immutable');
END;

CREATE TRIGGER media_resource_publication_state_once BEFORE UPDATE OF state ON media_resource_publications
WHEN OLD.state <> 'sealed' OR NEW.state <> 'published' OR NEW.public_version IS NULL OR NEW.request_digest IS NULL
BEGIN
  SELECT RAISE(ABORT, 'media publication transition is immutable');
END;

CREATE TRIGGER project_retirement_commit AFTER INSERT ON project_retirements BEGIN
 UPDATE projects SET status='deleting' WHERE id=NEW.project_id AND status='active' AND ready=1;
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'Retirement requires an active ready project') END;
 -- Same original authority after the status/source-generation transition, in this transaction.
 SELECT CASE WHEN NOT EXISTS (
WITH RECURSIVE
input(authority, intent, nonce, credential_key) AS (SELECT NEW.authority_json,json_object('projectId',NEW.project_id),NEW.nonce,NEW.credential_key),
clock(now_ms) AS (SELECT (CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))),
chain AS (
  SELECT g.*, 0 AS depth, json_array(g.id) AS visited FROM identity_grants g, input i
    WHERE g.id = json_extract(i.authority, '$.proof.grantId')
  UNION ALL
  SELECT p.*, c.depth + 1, json_insert(c.visited, '$[#]', p.id) FROM identity_grants p JOIN chain c ON p.id = c.parent_id
    WHERE c.depth < 8 AND NOT EXISTS (SELECT 1 FROM json_each(c.visited) WHERE value = p.id)
)
 SELECT 1 FROM input i,clock t JOIN projects p ON p.id=NEW.project_id
 JOIN project_resource_catalogues c ON c.project_id=p.id JOIN project_access_versions v ON v.project_id=p.id
 JOIN identity_sessions s ON s.id=json_extract(i.authority,'$.proof.sessionId')
 WHERE p.ready=1 AND p.mode='shared' AND p.subdomain=NEW.subdomain AND COALESCE(p.namespace,p.subdomain)=NEW.namespace
 AND p.storage_bucket IS json_extract(NEW.descriptor_json,'$.storage.bucket')
 AND p.storage_prefix=json_extract(NEW.descriptor_json,'$.storage.prefix')
 AND json_extract(i.authority,'$.sourcePolicy.slot')='platform'
 AND EXISTS(SELECT 1 FROM identities human WHERE human.user_id=NEW.person_id AND human.subject IS NOT NULL)
 AND (1=1  AND (json_type(i.authority, '$.sourcePolicy') IS NULL OR EXISTS (
 SELECT 1 FROM root_source_deployments d JOIN root_source_pins pin ON pin.deployment_id = d.deployment_id
 WHERE d.deployment_id = json_extract(i.authority, '$.sourcePolicy.deploymentId')
 AND d.revision = json_extract(i.authority, '$.sourcePolicy.revision') AND d.enabled = 1
 AND pin.slot = json_extract(i.authority, '$.sourcePolicy.slot')
 AND pin.pin_id = json_extract(i.authority, '$.sourcePolicy.pinId') AND pin.enabled = 1))
 AND NOT EXISTS(SELECT 1 FROM project_io_catalogues transition WHERE transition.state<>'completed' AND (transition.brand IS NULL OR EXISTS(SELECT 1 FROM project_io_catalogue_projects affected WHERE affected.operation_id=transition.operation_id AND affected.project_id=p.id) OR EXISTS(SELECT 1 FROM palette_attachments attachment WHERE attachment.project_id=p.id AND attachment.brand=transition.brand))) AND p.status = 'deleting'
 AND c.source_key = json_extract(i.authority, '$.catalogue.sourceKey')
 AND c.source_generation = json_extract(i.authority, '$.catalogue.sourceGeneration') + 1
 AND c.revision = json_extract(i.authority, '$.catalogue.revision')
 AND c.operations_hash IS NULL AND c.operations_json IS NULL

 AND v.revision = json_extract(i.authority, '$.accessRevision')
 AND json_extract(i.authority, '$.checkedAtMs') <= t.now_ms
 AND json_extract(i.authority, '$.sourceDeadlineMs') > t.now_ms
 AND (json_extract(i.authority, '$.cacheable') = 0 OR json_extract(i.authority, '$.decisionDeadlineMs') > t.now_ms)
 AND json_extract(i.authority, '$.proof.expiresAt') * 1000 > t.now_ms
 AND s.person_id = json_extract(i.authority, '$.proof.personId') AND s.revoked_at IS NULL
 AND s.created_at <= json_extract(i.authority, '$.proof.issuedAt') AND s.expires_at * 1000 > t.now_ms
 AND s.expires_at >= json_extract(i.authority, '$.proof.expiresAt')) AND (1=1  AND ((json_extract(i.authority, '$.proof.kind') = 'session' AND s.kind = 'session' AND s.grant_id IS NULL)
   OR (json_extract(i.authority, '$.proof.kind') IN ('program', 'delegated')
     AND (json_extract(i.authority, '$.proof.kind') <> 'program' OR (s.kind = 'program' AND s.grant_id = json_extract(i.authority, '$.proof.grantId')))
     AND EXISTS (SELECT 1 FROM chain g WHERE g.depth = 0 AND g.kind = json_extract(i.authority, '$.proof.kind')
       AND g.audience = json_extract(i.authority, '$.proof.audience') AND g.parent_token_id IS json_extract(i.authority, '$.proof.parentTokenId'))
     AND NOT EXISTS (SELECT 1 FROM chain g WHERE g.person_id <> s.person_id OR g.session_id <> s.id OR g.revoked_at IS NOT NULL
       OR g.expires_at * 1000 <= t.now_ms OR g.expires_at < json_extract(i.authority, '$.proof.expiresAt')
       OR g.issued_at > json_extract(i.authority, '$.proof.issuedAt') OR g.expires_at > s.expires_at)
     AND EXISTS (SELECT 1 FROM chain root WHERE root.parent_id IS NULL
       AND ((s.kind = 'program' AND root.kind = 'program' AND root.id = s.grant_id) OR (s.kind = 'session' AND root.kind = 'delegated')))))) AND (1=1
 AND NOT EXISTS(SELECT 1 FROM project_creations creation WHERE creation.state<>'completed' AND (creation.project_id IN (SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id) OR creation.template_project_id IN (SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id)))
 AND NOT EXISTS(SELECT 1 FROM projects candidate WHERE candidate.id IN (SELECT p.id UNION SELECT a.project_id FROM palette_attachments a JOIN tile_palettes own ON own.brand=a.brand WHERE own.project_id=p.id) AND NOT(1=1  AND NOT EXISTS(SELECT 1 FROM project_io_operations io WHERE io.project_id=candidate.id AND io.state<>'completed') AND NOT EXISTS(SELECT 1 FROM project_io_catalogues transition WHERE transition.state<>'completed' AND (transition.brand IS NULL OR EXISTS(SELECT 1 FROM project_io_catalogue_projects affected WHERE affected.operation_id=transition.operation_id AND affected.project_id=candidate.id) OR EXISTS(SELECT 1 FROM palette_attachments attachment WHERE attachment.project_id=candidate.id AND attachment.brand=transition.brand))))))
 ) THEN RAISE(ABORT,'Retirement authority changed') END;
END;
`,
  },
  {
    name: '0045_palette_ids_and_multi_palettes',
    sql: `-- Stable palette GUIDs and multiple palettes with distinct brands per project.
ALTER TABLE tile_palettes ADD COLUMN id TEXT;
UPDATE tile_palettes SET id = 'pal_' || brand WHERE id IS NULL;
CREATE UNIQUE INDEX tile_palettes_id ON tile_palettes(id);

ALTER TABLE project_io_palette_ensures ADD COLUMN palette_id TEXT;

DROP TRIGGER project_io_palette_ensure;
CREATE TRIGGER project_io_palette_ensure AFTER INSERT ON project_io_palette_ensures BEGIN
  INSERT INTO project_io_assert(required) SELECT NULL WHERE EXISTS(
    SELECT 1 FROM projects other WHERE other.id <> NEW.project_id AND COALESCE(other.namespace, other.subdomain) = NEW.brand
  );
  INSERT INTO tile_palettes(id, brand, project_id, created_at)
    VALUES(COALESCE(NEW.palette_id, 'pal_' || lower(hex(randomblob(12)))), NEW.brand, NEW.project_id, NEW.created_at_ms)
    ON CONFLICT(brand) DO NOTHING;
  INSERT INTO project_io_assert(required) SELECT NULL WHERE NOT EXISTS(
    SELECT 1 FROM tile_palettes WHERE brand = NEW.brand AND project_id = NEW.project_id
  );
  INSERT INTO palette_attachments(project_id, brand, attached_at) VALUES(NEW.project_id, NEW.brand, NEW.created_at_ms)
    ON CONFLICT(project_id, brand) DO NOTHING;
  UPDATE project_io_palette_ensures SET next_generation = (SELECT source_generation FROM project_resource_catalogues WHERE project_id = NEW.project_id)
    WHERE operation_id = NEW.operation_id;
  INSERT INTO project_io_assert(required) SELECT NULL WHERE NOT EXISTS(
    SELECT 1 FROM project_io_palette_ensures WHERE operation_id = NEW.operation_id
      AND next_generation IN (previous_generation, previous_generation + 1)
  );
END;
`,
  },
  {
    name: '0046_identity_session_dismissed',
    sql: `-- Allow hiding ended (revoked or expired) sessions and program keys from /account
-- without violating historical foreign keys such as project_invitations.issuer_session_id.
ALTER TABLE identity_sessions ADD COLUMN dismissed_at INTEGER;
`,
  },
];
