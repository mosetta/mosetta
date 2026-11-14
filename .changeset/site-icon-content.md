---
"@mosetta/content": patch
---

A site's icon is the site's own data: `@mosetta/content/siteIcon` keeps it in the site's content (`icon.json` — which picture; `icons/<tag>.json` — the picture, an SVG made safe or any other picture's bytes) and says its address on the site, `/favicon.ico?i=<tag>`. The host capability `icon` is gone.
