---
"@mosetta/cloudflare": patch
"@mosetta/content": patch
"@mosetta/server-action": patch
---

A site's people and roles are managed from its own address: `/__mosetta__/members` (the host capability `members`). The site's people see who holds which role and the roles the site has; whoever may `members.manage` gives a role — for the whole site or a part of it, to somebody known or new by their login — takes it back, and defines the site's own roles. Nobody gives, takes or defines beyond what they hold themselves (`covers` in `@mosetta/server-action/access`).
