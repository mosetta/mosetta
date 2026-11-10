---
"@mosetta/cloudflare": patch
---

Connecting GitHub is the cabinet project's own code: the cabinet's Worker only sends GitHub's addresses of the platform's app (`/__mosetta__/github/<step>` — the callback and setup URL registered at GitHub, the links a workbench gives) on to the cabinet's page `/github/<step>`, as they came. `@mosetta/cloudflare/github` exports the words for it — `authorizePage`, `installPage`, `backOf` beside the app's own (`appJwt`, `userToken`, `userInstallations`, `installationRepositories`); the cabinet's Worker no longer reads `GITHUB_APP_SLUG`, `GITHUB_APP_CLIENT_ID` or `GITHUB_APP_CLIENT_SECRET`.
