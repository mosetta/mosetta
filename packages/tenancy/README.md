# @mosetta/tenancy

The mosetta platform's project registry: people, projects and who may do what in them.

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

## Resource scopes

Logical resource scopes have stable project-local IDs; titles and descriptions are editable.
Every project starts with Common. `ProjectScopeRegistry` checks the authenticated person's
current roles and optional program ceiling before creating or updating a definition. Pass the
authorization revision read by the form. The adapter checks that revision in the same write,
so a concurrent role change cannot authorize a stale mutation. Updating also checks the scope's
own revision. Creating a scope does not grant any role.

The lower-level `createScope` and `updateScope` methods are storage operations for trusted
bootstrap code. Their optional authorization revision is a write guard, not an authentication
mechanism; user-facing hosts should use `ProjectScopeRegistry`.

## Project secrets

What a project's server tiles ask for by name — a database token, a mail key, a sender
address — kept in one store with a flag: a **secret** is sealed and never shown again, a
**setting** is kept and shown as it is.

- **Secret lookup scopes are paths**, separate from resource scopes: `/` (the whole project), `/<brand>`, `/<brand>/<tile>`
  (no version — a new version keeps its secrets). A tile is given the narrowest scope that names
  a value.
- **Sealing** (`aesGcmSealer`): AES-GCM under one root key (32 random bytes, base64), a fresh IV
  per value, and the value's project, scope and name as additional data — a value moved elsewhere
  does not open. The key comes from a provider the host names and is imported once, not
  extractable. `ISealer` is the seam for a key service that never lets its key out.
- `ProjectSecrets` — the rules over a store: names in `UPPER_SNAKE_CASE`, values of 8 KB at most,
  a listing without secrets' values, and resolving a name for a tile, keeping opened values in
  memory for 30 s (64 at most).
- Stores: `MemorySecrets`, `SqlSecrets` (`migrations/0006_secrets.sql`).
