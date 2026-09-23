# mosetta cabinet

The platform's own tenant: a distrojs application on `mosetta.org` that shows a signed-in person
their projects. It has no privileged door — each project is asked through its public description
endpoint (`/__distrojs__/project`) with the person's session, and answers whether they may edit
it. The projects it knows are listed in `config.json` (the content zone's runtime config).

- `pages/home` — `/`: the projects block (client-rendered: it needs the browser's session).
- `pages/workbench` — `/workbench`: the cabinet's own editing workbench (dogfood).
- `modules/cabinet` — the server module: the `projects` action.
- `modules/projects` — the block: cards with the public origin, the published routes, the door
  to the editor and the rewrite rules for the client's domain.

Deploying is the same as for any project (`build`, `deploy --content`, `wrangler deploy`); its
stores are folders `cabinet/` of the platform buckets.
