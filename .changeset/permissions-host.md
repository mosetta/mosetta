---
"@mosetta/cloudflare": patch
"@mosetta/server": patch
"@mosetta/server-action": patch
---

A host decides by what a person may do, not by a list of editors. What it vouches for to code is `{ id, via, login, may }` — `may` being the person's roles opened into allowances — and no `roles`; an action asks `can(caller, permission, place)` from `@mosetta/server-action/access`. A host's config carries `people` (what each may do, by id) in place of `editors` and `owners`: the platform reads it from the registry's roles, a host of one project says the people `EDITORS` names may everything. The host's doors ask for their own permission (`services.manage`, `secrets.manage`, `palettes.manage`); a project's palette is published by whoever may `code.release` there; a service is told what its person may do on the site the call comes from. A page's render is told who the caller is, never what they may do. `mosetta dev` vouches for the developer as somebody who may everything.
