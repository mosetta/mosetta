---
"@mosetta/server": patch
---

The runner wears and serves a site's own icon: it reads which icon the site has once per content generation, hands the render its address in place of the host's default, and answers `/favicon.ico` itself — the site's picture, else the host's default, else 404. An icon's address may be the site's own `/favicon.ico?i=<tag>`.
