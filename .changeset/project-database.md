---
"@mosetta/server-action": patch
"@mosetta/server": patch
"@mosetta/cloudflare": patch
"@mosetta/cli": patch
"@mosetta/tenancy": patch
---

Every project has a SQL database of its own, kept by the host and granted to its server actions: `DATABASE_TOKEN` gives a client shaped as Cloudflare D1's (`prepare().bind().first()/all()/raw()/run()`, `batch`, `exec`), so code and ORM drivers written for D1 run unchanged, plus `migrate(steps)` — the schema as named steps, each applied once. The database is SQLite in a Durable Object per project (`ProjectDatabase`, `PROJECT_DATABASE` binding) — the engine keeps the projects apart; the isolate holds a stub fixed to its project and names no database. `mosetta dev` runs the same object on local workerd, its file in `.mosetta/database/`. A platform may keep its registry in the cabinet project's database (`REGISTRY_FROM=database`, `CABINET_PROJECT`), read through the same client; `@mosetta/tenancy` exports its migrations as `REGISTRY_MIGRATIONS` for that, and how a token is made (`issueToken`, `labelOf`, the `mst_` prefix, the sign-in code) — the cabinet's own code manages a person's tokens, approves the CLI's sign-in, and makes and removes sites with the platform's store template from its own secrets (`@mosetta/cloudflare/provisioning` is exported for it: `provision`, `removeProject`, the stores of a project from the template); the cabinet's Worker answers the CLI's two session-less calls, the account, a site moved in, its icon and its secrets.
