---
"@mosetta/cloudflare": patch
"@mosetta/server": patch
"@mosetta/server-action": patch
---

Sessions carry the person's id (`sub`) and people are compared by it everywhere: a host's `EDITORS`, the keys a host gives programs, a service's person, the members who publish a project's palette. The platform's own code is published by the platform's owners — the owners of its own project, the cabinet's (`PLATFORM_PROJECT` in `@mosetta/tenancy`), read from the registry: `PUBLISH_TARGETS` names no `publishers` any more. The sign-in Worker asks the registry who a provider's account is (it needs the registry bound: `PROJECT_DATABASE` with `REGISTRY_FROM`/`CABINET_PROJECT`, or `PLATFORM_DB`); a strategy answers with the provider's own id for the person, and GitHub's is the account's number. What a host vouches for is `{ id, via, login, roles }`; `mosetta dev` says `{ id: 'developer', … }`. Sessions signed before carry no id and are not accepted: people sign in again.
