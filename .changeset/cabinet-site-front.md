---
"@mosetta/cloudflare": patch
---

The cabinet's Worker can stand in front of a site of the platform's own (`CABINET_SITE`): its endpoints stay its own, the pages are the site's, and a call of the site's actions from its own page goes with the person signed in — the platform's `Vouched` entrypoint gives the site a key of its own for them, for minutes. A front rewrites its own Origin and Referer to the site's.
