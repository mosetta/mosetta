# @mosetta/runtime-host

Unified Mosetta runtime host (`mosetta-rt`) built around a portable `JsEngine` / `HostOps` boundary, a thin upstream `denoland/rusty_v8` execution engine, and a TypeScript Control Plane (`createRuntime`).

Node.js acts strictly as the Control Plane (process lifecycle, hot-reload module deployment, route registration, and clean shutdown); zero bytes of HTTP, SQL, or S3 data-plane traffic are proxied through Node.js.

## Workspace Layout

- `src/` — TypeScript Control Plane (`@mosetta/runtime-host`, `/platform`, `/dev`): binary resolver, loopback Control API client, `createRuntime()` process handle (`AsyncDisposable`), system-role platform bootstrap, and `mosetta dev --runtime native` integration.
- `native/crates/mosetta-host-api` — Serializable `JsEngine`, `HostOps`, `InvocationGrant`, `ExecutionLimits`, `ModuleGraph`, and SSRF policy (zero dependency on V8).
- `native/crates/mosetta-sql` — Multi-namespace embedded SQLite engine (`rusqlite`) with Group Commit, concurrent WAL reader pools, `_mosetta_migrations`, Hrana v2 pipeline support, and WAL-frame mTLS replication (zero dependency on V8).
- `native/crates/mosetta-storage` — Streaming self-host S3 storage with `.objects.sqlite` compatibility, pure-Rust AWS SigV4 (header + presigned URLs), CAS preconditions, `ListObjectsV2`, `vps_mutable_objects`, and garbage collection (zero dependency on V8).
- `native/crates/mosetta-host-ops` — Production `HostOps` implementation wiring `mosetta-sql`, `mosetta-storage`, scoped secrets, zero-hop worker `INVOKE`, and SSRF-hardened outbound `fetch` (zero dependency on V8).
- `native/crates/mosetta-orchestrator` — Fair admission scheduler (`System` vs `Project` pools), granular LRU context eviction, and deterministic per-invocation capability grants (zero dependency on V8).
- `native/crates/mosetta-ingress` — Unified HTTP/1.1 + HTTP/2 (`h2c`) ingress, direct static/S3 serving (zero V8), perimeter guard, Edge HTML cache, sharded rate limiter, cluster invalidation bus, and token-protected loopback Control Plane API (zero dependency on V8).
- `native/crates/mosetta-backup` — Native disaster-recovery backup engine (online SQLite snapshots, incremental WAL deltas, deduplicated S3 static sync, AES-256-GCM encryption, `verify`, `restore`, `prune`, and primary-gated `BackupScheduler`; zero dependency on V8).
- `native/crates/mosetta-engine-v8` — Isolated V8 execution engine built on upstream `v8` (`denoland/rusty_v8`) with native ESM module loading, cooperative per-project I/O multiplexing, Web APIs, Web Crypto, streaming bodies, and CPU/OOM/wall-clock enforcement.
- `native/crates/mosetta-rt` — Unified `mosetta-rt` CLI binary (`version`, `selftest`, `serve`, `bench-stage2`, `bench-stage3`, `lab-bridge`, `backup`, `verify`, `restore`, `backup-prune`).

## Quick Start

```ts
import { createRuntime } from '@mosetta/runtime-host';

await using runtime = await createRuntime({ port: 0, internalPort: 0 });
await runtime.registerRoute({ host: 'localhost', target: { kind: 'project', projectId: 'demo' } });
await runtime.deployModule({
  tenantKey: 'prj:demo:main',
  entry: 'index.mjs',
  modules: {
    'index.mjs': 'export default { fetch() { return Response.json({ ok: true }); } };',
  },
});

const response = await fetch(`${runtime.url}/`);
console.log(await response.json());
```

Run local development on the native runtime:

```bash
mosetta dev --runtime native
```

## Commands

```bash
# Run full Rust workspace tests (with V8)
cargo test --manifest-path native/Cargo.toml --workspace

# Run Rust workspace tests without V8 (mock engine only)
cargo test --manifest-path native/Cargo.toml --workspace --no-default-features

# Run clippy with warnings denied (with and without V8)
cargo clippy --manifest-path native/Cargo.toml --workspace --all-targets -- -D warnings
cargo clippy --manifest-path native/Cargo.toml --workspace --all-targets --no-default-features -- -D warnings
```
