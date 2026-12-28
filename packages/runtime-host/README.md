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

## Native execution policy

The following settings are read by `mosetta-rt serve` at startup. The host chooses
the grant and the scheduling account for every call. A worker name has no authority.

| Setting | Default | Meaning |
| --- | ---: | --- |
| `MOSETTA_RT_SYS_STARTUP_CPU_MS` | 3000 | Platform module evaluation |
| `MOSETTA_RT_SYS_CPU_MS` | 5000 | Platform invocation CPU |
| `MOSETTA_RT_SYS_WALL_TIMEOUT_MS` | 30000 | Platform elapsed time |
| `MOSETTA_RT_PRJ_STARTUP_CPU_MS` | 500 | Project module evaluation |
| `MOSETTA_RT_PRJ_CPU_MS` | 500 | Project invocation CPU |
| `MOSETTA_RT_PRJ_WALL_TIMEOUT_MS` | 5000 | Project elapsed time |
| `MOSETTA_RT_SYSTEM_THREADS` | `auto` | Fixed reservation, an integer from 1 to workers minus one, or experimental `dynamic` |
| `MOSETTA_RT_CONTEXT_MODE` | `warm` | Reuse a compatible realm, or opt into `fresh` or `code-cache` |

Budget values must be integers from 1 through 3600000 ms. Individual deployment
limits can override defaults. The API build path keeps its separate broker timeout
and artifact limit (600 seconds and 64 MiB by default). A nested deadline cannot
exceed the remaining time of its caller. Calls within one foreground project chain
share admission, with at most 16 concurrent children and eight nested levels.
A cancelled write may already have started. Check its durable result before retrying.

The default mode still allows globals to survive across requests within a realm.
Never store caller data there. Both experimental modes create a clean JS context on
each invocation. The latter reuses V8 compilation data local to one isolate and
evaluates modules again. No application initialization or request state is snapshotted.
Unset both experimental options and restart to restore the default scheduling and reuse policy.

## Explicit cache on the native host

When granted, `caches.default` offers `match`, `put` and `delete` for anonymous
GET keys. Store a 200 response with explicit `Cache-Control: public, max-age=60`.
Responses with cookies, Vary, private or no-store directives are ineligible.
`--disable-edge-cache` disables automatic platform response caching. A separate
experimental `env.CACHE` binding is available to scoped native workers for JSON values.
The portable SDK does not require this binding.

**Other users of the same scope can read cached values. Never cache personal data,
credentials, tokens, secrets or authorization decisions.** Arbitrary JSON cannot
be automatically classified. Use a data revision in the key when content changes
independently of the code. Read fresh data on a miss.

```js
const key = 'public-categories:' + revision;
const categories = env.CACHE
  ? await env.CACHE.getOrCompute(key, 60, loadPublicCategories)
  : await loadPublicCategories();
```

`get(key)` returns an independent copy or `undefined`. `set(key, value, ttlSeconds)`
and `delete(key)` return a boolean. Use JSON-safe values. Concurrent misses share
a best-effort fill lease for up to two seconds. All operations require a live grant.
Entries are local to this process and scope (project, grant, module and version).
TTL is capped at one day, entries at 2 MiB including metadata, scopes at 8 MiB and
the process cache at 32 MiB of accounted data or 4096 entries. Eviction, restart
and routing to another node can cause misses at any time.

## Local HTTPS load experiment

From the repository root, build the release binary and use an unused output
filename. Each run appends per-request measurements and health counters without
request or response bodies. The workload uses local TLS, the three production
platform bundles and seeded test sites. All listeners use loopback and dynamic ports.

```bash
cargo build --manifest-path packages/runtime-host/native/Cargo.toml --locked --release --bin mosetta-rt
MOSETTA_RT_BIN="$PWD/packages/runtime-host/native/target/release/mosetta-rt" \
MOSETTA_RT_SYSTEM_THREADS=3 MOSETTA_BENCH_TRIAL=0 MOSETTA_BENCH_OUT=/tmp/rt.ndjson \
MOSETTA_BENCH_SSO=1 MOSETTA_BENCH_RPS=600 MOSETTA_BENCH_MS=550 \
pnpm exec vitest run packages/runtime-host/test/realPlatformBundlesE2E.test.ts
node packages/runtime-host/scripts/reportRuntimeLoad.mjs /tmp/rt.ndjson
```

Repeat with 2, 1 and dynamic in rotating order and increment the trial number.
`MOSETTA_BENCH_PROFILE` selects render, identity, database or mixed. Omit it to run
all four. Set `MOSETTA_BENCH_SSO=1` to establish site sessions via the local test identity provider before the SQL workload. A separate site issues 20 reads per second during partial peaks. Samples
record route, site, status, correctness, elapsed and first-byte microseconds from
scheduled arrival. CPU and RSS sampling requires Unix `ps`. RSS is sampled at
phase boundaries. Reported successful throughput includes the time to drain each phase.
