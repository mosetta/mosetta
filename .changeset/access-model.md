---
"@mosetta/server-action": patch
"@mosetta/content": patch
---

What a caller may do, as a model of its own. `@mosetta/server-action/access`: a host vouches for a caller's allowances (`may` — a permission or a pattern of them, for the whole site or a part of it: `pages/blog/*`) and an action asks `can(caller, permission, place?)`; people are given roles — named sets of permissions that may include other roles — which a host opens into allowances with `allowancesFor(grants, roles)`. `@mosetta/content/access`: the permissions of a site as the platform and the editor know them, and the roles every site has (`owner`, `editor`).
