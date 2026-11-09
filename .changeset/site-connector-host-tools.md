---
"@mosetta/server-action": patch
"@mosetta/content": patch
"@mosetta/cloudflare": patch
"@mosetta/editor": patch
---

A site's connector for assistants serves the host's own tools beside its palettes' tools.

- `@mosetta/server-action/mcp`: `remoteMcpTools(url, options)` — a server whose tools are another MCP server's, every list and call forwarded with the caller's key; `joinedMcpServers(name, servers, instructions)` — several servers as one, the first to name a tool serving it, a call asking no server after the one that serves it; a tool's answer may carry pictures; a server's instructions may be found out at the handshake.
- `@mosetta/content/host`: the capability `tools` — where a host speaks its own tools for the site.
- `@mosetta/cloudflare`: the platform's host declares `tools` (`/__mosetta__/tools`) — the tools of the workbench's assistant (previews, pictures of pages, media, web pages, the site's code, notes, resources, icon, journal) as MCP, for the site's editors, a code call with a token made for it and taken back after.
- `@mosetta/editor`: the `mcp` handler joins the site's tools and the host's (the palettes' first; host tools `host/<name>` in its settings), tells how the content tools are worked with when the host does not; `discard_draft`; `create_draft`, `edit_draft` and `create_page` give a link that shows the draft for a day.
