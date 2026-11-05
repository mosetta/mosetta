-- A PROJECT'S RESOURCES: what lies outside the platform and belongs to the project's story — the
-- repository its site's code came from, the address of the site it moved away from. The assistant
-- reads them for any of the project's editors; the workbench lists them. One row a resource: its
-- id is its kind and what it names (`github:owner/repo`, `web:https://old.example`).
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
