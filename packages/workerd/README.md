# @mosetta/workerd

Cloudflare hosts consume this package as TypeScript source. The worker delegates requests
to the server's FactoryGate. Durable Objects provide per-project SQLite databases and
WorkerEntrypoints expose scoped capabilities to isolates.

Local development runs in Node.js. Use `@mosetta/dev-runtime` for `mosetta dev` and local
test hosts. The former `@mosetta/workerd/dev*` entrypoints have been removed.

| Entry | What it holds |
|---|---|
| `@mosetta/workerd/worker` | Production `workerd` Worker entry re-exporting `StoreCapability` |
| `@mosetta/workerd/storeCapability` | `StoreCapability` `WorkerEntrypoint` shell |
| `@mosetta/workerd/database` | `ProjectDatabase`, `ProjectAppDatabase`, `ProjectInternalDatabase`, and `DatabaseCapability` |
