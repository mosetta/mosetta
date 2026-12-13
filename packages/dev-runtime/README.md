# @mosetta/dev-runtime

Pure-JS local development runtime for Mosetta running on Node 22.15+ / Node 24 without `workerd` or Docker:

- `NodeWorkerLoader`: implements `IWorkerLoader` over `node:worker_threads` with LRU warm-worker pooling, `MessagePort` capability RPC + streaming SSE, and strict Cloudflare Workers ∩ VPS (`supabase/edge-runtime`) intersection limits (`128 MB` heap cap, `50 ms` active CPU per request, `30 s` wall timeout, `50` external subrequests, blocked `node:*`/`cloudflare:*`/`deno:*` imports, read-only `process.env.NODE_ENV`, blocked runtime WebAssembly compilation, SSRF guard).
- `startDevServer`: single-port `node:http` dev server with `node:sqlite`-backed local content, project memory, secrets, app `DATABASE`, static/S3 serving, echo translator, and SSE live reload.

`mosetta import <file.tar.gz> --local --root <checkout>` installs an archive in a separate
managed profile. `mosetta dev --root <checkout>` serves that profile with the checkout's app
code and tile dependencies. The local developer can access the restored scopes, role catalogue,
project memory and private media after opening the developer session link. Archives with an
application SQL dump require Node 24.10 or later.
