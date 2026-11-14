---
"@mosetta/tenancy": patch
---

A person is the id the platform gives them, not a sign-in and a login. `IUserRef` is `{ id }`; `IPerson` adds how they are shown (`via`, `login` — words, never compared). How a provider knows a person is an identity linked to them: `signIn({ issuer, subject, login })` answers the person — the same one whatever they rename, the one awaiting a first sign-in under that login, or a new one — and `personAt(issuer, login)` names somebody who may never have signed in. `ensureUser` is removed; a project limit nobody set is `null` (a newcomer's applies). Memberships, tokens, the CLI's sign-in requests and GitHub installations are kept by the person's id (migration `0014_people_by_id` carries what was kept by login). The registry's project resources and journal are removed with their tables — they are a site's own data.
