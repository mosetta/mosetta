---
"@mosetta/server-action": patch
"@mosetta/server": patch
"@mosetta/tenancy": patch
"@mosetta/cloudflare": patch
"@mosetta/cli": patch
---

A server action asks the project's secrets by name — `SECRETS_TOKEN` (`get(name)` → the value or null) — and reads the
request it answers — `REQUEST_TOKEN` (its address and headers). The host grants each server module's isolate a
capability for its own scopes (`/`, `/<namespace>`, `/<namespace>/<module>`, the narrowest wins); no value sits in an
isolate's env, and pages get none. The registry keeps a project's secrets and plain settings, sealed with AES-GCM under
a root key the host provides. `mosetta dev` reads them from `.mosetta/secrets.json`.
