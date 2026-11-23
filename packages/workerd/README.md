# @mosetta/workerd

Cloudflare `workerd` runtime adapter for Mosetta: thin `DurableObject` and `WorkerEntrypoint` shells
for store capabilities, per-project SQLite databases, and the local development worker (`mosetta dev`).
Consumed as TypeScript source by hosts and the CLI.

| Entry | What it holds |
|---|---|
| `@mosetta/workerd/worker` | Production `workerd` Worker entry re-exporting `StoreCapability` |
| `@mosetta/workerd/devWorker` | Local development `workerd` Worker entry (`mosetta dev`) |
| `@mosetta/workerd/storeCapability` | `StoreCapability` `WorkerEntrypoint` shell |
| `@mosetta/workerd/database` | `ProjectDatabase`, `ProjectAppDatabase`, `ProjectInternalDatabase`, and `DatabaseCapability` |
