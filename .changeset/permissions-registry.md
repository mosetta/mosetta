---
"@mosetta/tenancy": patch
---

A person holds roles on a project — several, each for the whole site or for a part of it — and a project defines roles of its own beside `owner` and `editor`: named sets of permissions that may include other roles. `setMember` is replaced by `grant(project, user, role, where?)` and `revoke`; `removeMember` takes every role back; `roles`, `setRole`, `removeRole` keep a project's own roles. A membership lists the roles held (`IMembership.grants`), a member is one role held (`IMember` with `where`). `TRole` and `ROLES` are removed; migration `0015_roles_and_grants`.
