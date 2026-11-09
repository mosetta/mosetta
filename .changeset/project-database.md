---
"@mosetta/server-action": patch
"@mosetta/server": patch
"@mosetta/cloudflare": patch
"@mosetta/cli": patch
---

Every project has a SQL database of its own, kept by the host and granted to its server actions: `DATABASE_TOKEN` gives a client shaped as Cloudflare D1's (`prepare().bind().first()/all()/raw()/run()`, `batch`, `exec`), so code and ORM drivers written for D1 run unchanged. The database is SQLite in a Durable Object per project (`ProjectDatabase`, `PROJECT_DATABASE` binding) — the engine keeps the projects apart; the isolate holds a stub fixed to its project and names no database. `mosetta dev` runs the same object on local workerd, its file in `.mosetta/database/`.
