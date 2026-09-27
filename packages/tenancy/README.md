# @distrojs/tenancy

The distrojs platform's project registry: people, projects and who may do what in them.

The platform talks to the registry through a port of **domain operations** — find a project by
its subdomain, create a project with its owner, list a person's projects, manage members and a
person's project limit. There is no SQL and no transaction in the port: an operation that must be
atomic (creating a project only while the subdomain is free and the owner is within their limit)
is atomic inside the adapter.

## Adapters

- `MemoryRegistry` — in memory, for tests and database-less setups.
- `SqlRegistry` — over any database exposing a small D1-shaped API (`prepare().bind().first()/all()/run()`,
  `batch()` as a transaction). A Cloudflare D1 binding is one as is. The SQL is the subset SQLite
  and Postgres share (`?` placeholders, `INSERT … SELECT … WHERE`, `ON CONFLICT … DO UPDATE`).
- `CachedRegistry` — a short-lived cache in front of any registry for the per-request lookup by
  subdomain (found: 30 s, unknown: 2 s by default).

The schema lives in `migrations/` as plain SQL files, applied in order.

## Rules the adapters keep

- A new person may own **0** projects; the platform raises the limit per person.
- A subdomain is 3–32 lowercase letters, digits and hyphens, and not one the platform reserves.
- A project always has an owner: the last one cannot be removed.
- Logins are compared case-insensitively.
