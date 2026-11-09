---
"@mosetta/cloudflare": patch
---

The landing's addresses work through the front door: an address that asks a program to sign in names its metadata on the front door's host, and that metadata names the address there as the resource, so an MCP client connected to `https://<domain>/mcp` accepts it; signing in stays on the landing's own host.
