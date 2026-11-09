---
"@mosetta/content": patch
"@mosetta/cloudflare": patch
---

A page's edits take `{"op":"ssr","node"?:id,"value":true|false|null}` — whether the server renders, as the editor's "server render" box sets it: on the page's root it decides for the page, false on a block leaves its branch to the browser, null takes the word back. A page made with the MCP server's `create_page` renders on the server from the start, as the workbench assistant's pages do.
