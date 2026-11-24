# @mosetta/vps

Layer 1 VPS runtime adapter for running the full Mosetta platform on `supabase/edge-runtime` alongside `sqld`, S3-compatible object storage (such as Garage or MinIO), and a reverse proxy (such as Caddy).

## Components

- `EdgeRuntimeWorkerLoader`: Implements `IWorkerLoader` over `EdgeRuntime.userWorkers.create`, materializing composed modules (including WebAssembly modules via `.wasm.mjs` wrappers and an import map) and bridging per-request capabilities (`STORE_*`, `GRANT_*`, `SECRETS`, `DATABASE`, `CALLER_OUTBOUND`, `PERSONAL_MEMORY`, `PLATFORM`, `CODE_IO`) over loopback HTTP with streaming SSE lifetime tracking, LRU isolate eviction, and per-site supervisor-kill circuit breaking.
- `createVpsHostExports`: In-process host context `exports` factories implementing all Mosetta capability entrypoints without Cloudflare Worker bindings.
- `createVpsMainHandler`: Unified multi-host request router wiring `auth.<PLATFORM_DOMAIN>`, `api.<PLATFORM_DOMAIN>`, `platform.<PLATFORM_DOMAIN>`, `<PLATFORM_DOMAIN>`, `*.<PROJECTS_DOMAIN>`, internal loopback capability dispatch, and an opt-in local OIDC provider (`DEV_IDP_ENABLED=1`).
- `InMemoryRateLimiter` and `caddyClientIp`: Portable rate limiting and reverse-proxy client IP extraction.
- `createDevIdp`: Opt-in local RS256 OIDC + PKCE identity provider for local development and automated smoke testing.

## Bundling

```bash
pnpm --filter @mosetta/vps run bundle
```

Produces `dist/main/index.js` ready to run inside `supabase/edge-runtime`.
