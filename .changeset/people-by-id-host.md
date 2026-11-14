---
"@mosetta/cloudflare": patch
"@mosetta/server": patch
"@mosetta/server-action": patch
---

Sessions carry the person's id (`sub`) and people are compared by it everywhere: a host's `EDITORS`, the API's `publishers`, the keys a host gives programs, a service's person. The sign-in Worker asks the registry who a provider's account is (it needs the registry bound: `PROJECT_DATABASE` with `REGISTRY_FROM`/`CABINET_PROJECT`, or `PLATFORM_DB`); a strategy answers with the provider's own id for the person, and GitHub's is the account's number. What a host vouches for is `{ id, via, login, roles }`; `mosetta dev` says `{ id: 'developer', … }`. Sessions signed before carry no id and are not accepted: people sign in again.
