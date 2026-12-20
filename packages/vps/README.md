# @mosetta/vps

The VPS adapter runs Mosetta on Node.js alongside `sqld`, S3-compatible storage such as Garage or MinIO, and a reverse proxy such as Caddy.

## Worker execution

The [VPS entrypoint](../../deploy/vps/single/workerd-entry.mjs) starts a [workerd loader](../node-host/src/index.mjs) backed by [@mosetta/isolate](../isolate/README.md). See the [build instructions and resource controls](../../deploy/vps/workerd/README.md).

`createVpsMainHandler(env, runtime)` requires a loader in `runtime.loader`. The caller waits for the loader to become ready before accepting requests and awaits `handler.dispose()` on shutdown. The handler owns the loader once initialized.

The Node host scopes worker identities by site and selects the methods exposed on each binding. Only telemetry can finish pending notifications after the response ends. The VPS adapter applies extended CPU and time limits to trusted publishing and assistant operations.

## Requests and storage

- The handler routes the platform, authentication, API, project and verified custom domains.
- `createVpsHostExports` supplies the database, secret, object storage and request capabilities granted to a worker.
- `runtime.publicFetch` overrides the guest's public network transport. Configured public code and CDN reads use the host's read-only object storage connection. The host keeps its private `runtime.fetchImpl` separate.
- `FsResponseCache` stores cacheable responses on local disk. `InMemoryRateLimiter` and `caddyClientIp` provide rate limiting and reverse-proxy client address extraction.
- Local development and smoke tests can enable the OIDC provider with `DEV_IDP_ENABLED=1`.
