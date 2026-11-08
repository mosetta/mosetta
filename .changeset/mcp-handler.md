---
"@mosetta/server-action": patch
"@mosetta/content": patch
"@mosetta/server": patch
"@mosetta/cloudflare": patch
"@mosetta/react": patch
"@mosetta/build": patch
---

An assistant's connector is an ordinary handler, and an address has settings like a block.

- `@mosetta/server-action`: `@mosetta/server-action/mcp` — `serveMcp` (the protocol from a handler) and `siteActionTools` (a server whose tools are the site's actions, each called with an ordinary request carrying the caller's own key); a handler declares the settings of its addresses (`settings` beside its description).
- `@mosetta/build`: what a server module offers (its tools, its handlers with their settings) is written into its private descriptor at build.
- `@mosetta/server`: the site lists what its modules offer for anybody (`GET /api/server-action/`), from the catalog; the runner no longer speaks MCP itself and no longer asks modules on the fly; actions and handlers fetch their own site through the zone's front door.
- `@mosetta/content`: an address is a handler of its root's server module, its root's settings the address's.
- `@mosetta/cloudflare`: the site's own OAuth key reaches its code (a handler calls the site's actions with it); the platform's token still does not.
- `@mosetta/react`: an editor side may give `Endpoint` beside `Component` — the form of an address's settings, mounted with `placement: 'endpoint'` (`useEditorEndpoint` names the handler).
