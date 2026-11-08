---
"@mosetta/server-action": patch
"@mosetta/content": patch
"@mosetta/server": patch
"@mosetta/cloudflare": patch
---

A site's addresses: routes answered by server code instead of a page, kept and published like pages.

- `@mosetta/server-action`: handlers (`ServerEndpoint`, `DiServerEndpoint`) get the request whole and answer with their own `Response` — status, headers, a stream; an action may describe itself and offer itself as a tool for assistants (`@DiServerAction(token, { description, tool, readOnly })`); a module says what it offers when the runner asks (`describeServices`, input schemas as JSON Schema via `jsonSchemaOf`).
- `@mosetta/content`: a page document with `endpoint` is an address — a module's handler, or an MCP connector whose children are its tools (`@mosetta/content/endpoints`); the roots file keeps what the runner serves; page edits by operations moved here (`@mosetta/content/pageEdits`).
- `@mosetta/server`: the runner serves addresses before the site — a handler's request whole, an MCP connector itself (tools are the site's actions, called as the signed-in person); `GET /api/server-action/` lists what the site's modules offer, to its editors; a page's render is never told the person's roles.
- `@mosetta/cloudflare`: the host signs programs in itself (OAuth 2.1: metadata, dynamic registration, consent on the site's own page, PKCE, keys good on that site only), so an assistant connects to a site's MCP by its address.
