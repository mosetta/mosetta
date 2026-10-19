# mosetta cabinet

The platform's own tenant: a mosetta application on `mosetta.org` that shows a signed-in person
their projects and creates new ones. Both are answered by the Worker itself
(`/__mosetta__/projects`), not by tile code: the project registry and the shared bucket stay
with the Worker, and no session token reaches a factory line. A new project is a registry record and
a copy of the template project's content; nothing is deployed for it.

- `pages/home` — `/`: the projects block (client-rendered: it needs the browser's session).
- `pages/workbench` — `/workbench`: the cabinet's own editing workbench (dogfood).
- `tiles/projects` — the block: the new-project form (shown while the person's limit allows),
  cards with the doors to the site and its editor, and the rewrite rules for a client's domain.

Deploying is the same as for any project (`build`, `deploy --content`, `wrangler deploy`); its
stores are folders `cabinet/` of the platform buckets. Creating projects needs the registry
database bound and the `PLATFORM_PROVIDERS` secret set (see `wrangler.jsonc`).
