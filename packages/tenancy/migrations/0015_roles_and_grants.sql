-- ROLES AND WHO HOLDS THEM. A member held one role of two; now a person may hold several roles on a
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
