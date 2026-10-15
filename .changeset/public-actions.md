---
"@mosetta/build": patch
"@mosetta/server": patch
"@mosetta/cloudflare": patch
---

A server module named `<name>.public.ts` answers visitors of the site, not only its editors: it is built, named and
called like any server module, and its private descriptor says `public`. A host lets a non-editor's call on as a
visitor's — with no identity, limited per site, module and address, a form's size at most — and the runner answers it
from a public module only. Opening or closing a module under a version already released is refused.
