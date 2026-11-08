---
"@mosetta/cloudflare": patch
---

The sign-in for programs takes the agreement posted from its own page in every browser: the consent page no longer hides its origin (a `no-referrer` page's form is sent with `Origin: null`), and the page is told apart from another site's by the browser's own `Sec-Fetch-Site`.
