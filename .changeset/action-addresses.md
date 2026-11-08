---
"@mosetta/server-action": patch
"@mosetta/content": patch
"@mosetta/server": patch
"@mosetta/cloudflare": patch
"@mosetta/build": patch
---

An action at an address of the site: a JSON API at a route of its own, without a handler.

- `@mosetta/content`: an address may be bound to an action (`endpoint: { kind: 'action', action }`).
- `@mosetta/server`: such an address calls the action as at its own route — the body its input, a GET's query its input.
- `@mosetta/server-action`: an action offers itself at an address (`address: { route }` beside its description).
- `@mosetta/build`: the catalog keeps every action of a module, with what it offers.
- `@mosetta/cloudflare`: a changing request a browser sent from another site vouches for nobody by its cookie outside the editing surfaces — it goes on as a visitor's.
