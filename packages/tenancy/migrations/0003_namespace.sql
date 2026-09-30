-- A project's NAMESPACE: the author name its own prefabs (and modules, should it get code) are
-- referenced by — `_ns_<namespace>_t_prefab_n_<name>_v_live`. Given at creation from the subdomain
-- and kept when the site is renamed; unique, like a library's.
ALTER TABLE projects ADD COLUMN namespace TEXT;
UPDATE projects SET namespace = subdomain WHERE namespace IS NULL;
CREATE UNIQUE INDEX projects_namespace ON projects (namespace);
