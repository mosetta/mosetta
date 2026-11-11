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
];
