---
"@mosetta/server": patch
"@mosetta/react": patch
---

A page's stylesheets — and its loader — are fetched with CORS whether they carry a hash or not, so the copy a browser
keeps has the CDN's CORS headers and a later CORS read of the same file is answered from it.
