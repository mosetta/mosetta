---
"@mosetta/cloudflare": patch
"@mosetta/cli": patch
---

A site's secrets are set where they are sealed — on the site's own host (`/__mosetta__/secrets`). The cabinet's front takes `/__mosetta__/sites/<name>/secrets` there for the person it vouches for: signed in on a page of the cabinet, or a program with the person's platform token. The cabinet's Worker no longer answers `/__mosetta__/projects` (the account, a project's secrets) and holds no root key; the account is the cabinet's own code. `mosetta secret` goes the same way, by the site's name; its default scope is the brand of `mosetta.json`, else the site's name.
