# @mosetta/vps

Layer 1 VPS runtime adapter for running the full Mosetta platform on Node.js and [@mosetta/isolate](../isolate/README.md) alongside `sqld`, S3-compatible object storage (such as Garage or MinIO), and a reverse proxy (such as Caddy).

## Components

- The VPS image starts a [Node host](../../deploy/vps/single/workerd-entry.mjs) that supplies the [workerd loader](../../deploy/vps/single/workerd/loader.mjs) through the existing worker port. It maps site identities and capability types to the pool. See [resource controls and build instructions](../../deploy/vps/workerd/README.md).
- Legacy `EdgeRuntimeWorkerLoader` implements `IWorkerLoader` over `EdgeRuntime.userWorkers.create`, materializing composed modules (including WebAssembly modules via `.wasm.mjs` wrappers and an import map) and bridging per-request capabilities (`STORE_*`, `GRANT_*`, `SECRETS`, `DATABASE`, `CALLER_OUTBOUND`, `PERSONAL_MEMORY`, `PLATFORM`, `CODE_IO`) over loopback HTTP with streaming SSE lifetime tracking, LRU isolate eviction, and per-site supervisor-kill circuit breaking.
- `createVpsHostExports`: In-process host context `exports` factories implementing all Mosetta capability entrypoints without Cloudflare Worker bindings.
- `createVpsMainHandler`: Unified multi-host request router wiring `auth.<PLATFORM_DOMAIN>`, `api.<PLATFORM_DOMAIN>`, `platform.<PLATFORM_DOMAIN>`, `<PLATFORM_DOMAIN>`, `*.<PROJECTS_DOMAIN>`, internal loopback capability dispatch, and an opt-in local OIDC provider (`DEV_IDP_ENABLED=1`).
- `InMemoryRateLimiter` and `caddyClientIp`: Portable rate limiting and reverse-proxy client IP extraction.
- `createDevIdp`: Opt-in local RS256 OIDC + PKCE identity provider for local development and automated smoke testing.

## Executor boundary

The Node image uses `createVpsHostHandler` with an injected loader. Its adapter selects the allowed methods of each Mosetta binding. Only telemetry opts into notification draining. The Node bundle excludes the Deno isolate pool, module materializer and loopback capability bridge. The compatibility entry `createVpsMainHandler` retains the Edge Runtime fallback for consumers of the legacy bundle.

## Legacy Deno bundling

```bash
pnpm --filter @mosetta/vps run bundle
```

Produces `dist/main/index.js` for callers of the legacy Deno entry. The current images use the Node host and do not load this bundle.
