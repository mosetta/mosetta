---
"@mosetta/server": patch
"@mosetta/cloudflare": patch
---

A server action's own way out: where the host gives one (`SiteOutbound`), a request to the action's own site comes back in through the host — a handler calls the site's actions by `fetch` on Cloudflare too, where a zone's subrequest to itself would skip the Worker.
