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
| `MOSETTA_RT_CONTEXT_MODE` | `warm` | Permit compatible realm reuse, or force `fresh` or `code-cache` for all calls |
| `MOSETTA_RT_PROJECT_CONTEXT_POLICY` | `reusable` | Set to `isolated` to require fresh project calls while keeping platform calls warm |
| `MOSETTA_RT_ISOLATED_PROJECTS` | `[]` | JSON array of exact project IDs that require independent calls |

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

Native platform bundles protect `/workbench` by default, including when
`EDIT_PAGES` is unset or empty. A custom comma-separated list replaces the
default. Include every editor path in it.

## Choosing JS state lifetime

Choose `contextPolicy` on a native deployment, a startup manifest worker, or the
options for `deployProject` and `startNativeDevRuntime`. For example, the following
worker returns 1 on every invocation, including overlapping calls.

```ts
await runtime.deployModule({
  tenantKey: 'prj:demo:main',
  contextPolicy: 'isolated',
  modules: {
    'index.mjs': 'let calls = 0; export default { fetch() { return Response.json(++calls); } };',
  },
});
```

- `reusable` (default) lets V8 reuse a compatible execution context. Reuse depends
  on the lane and eviction. Never rely on globals for persistence or put caller data there.
- `isolated` starts a new context with a new module evaluation for each execution.
  It shares the underlying isolate, SQL, storage and any explicitly granted public cache.
  It provides no process or crash isolation and does not disable HTTP response caching.
- A stricter host requirement always wins. For example, with global `warm`,
  `MOSETTA_RT_ISOLATED_PROJECTS='["project-a","project-b"]'` isolates the selected
  sites' dynamic SSR and ServerAction code. Use the owning project ID, not a
  palette database identifier. A project ID list cannot relax a global policy.
  Global `fresh` and `code-cache` also recreate platform contexts.

Trusted host integrations using the native loader can pass `contextPolicy` in
`getEntrypoint(undefined, { props: { bindings, contextPolicy: 'isolated' } })`
on each call. The loader consumes the policy before guest props are serialized.
The native `LOADER.eval` equivalent is a top-level option. An isolated call
bypasses the warm context cache, including on a graph hit. A later reusable call
may resume an earlier warm context. Redeploy to retire old state when changing
policy permanently. Visitor headers and URL parameters cannot select the mode.

Use `runtime.health()` to check `contextPolicies` and each deployment's policy.
The native client checks for isolation support before deploying with `isolated`.
For packaged releases update the binary and platform bundles together. These
settings apply to the native host. There is no new field in site content or
the portable Author SDK.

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

## Local server telemetry

A host can send site traces to a local collector. By default both processes
share a network namespace. Set `TELEMETRY_INGEST_URL` to a loopback HTTP origin with an
explicit non-default port, such as `http://127.0.0.1:9100`, and supply
`TELEMETRY_INGEST_SECRET` through the host's private environment. The
collector must already be running. The binary does not start a listener for it.

On Unix, containers with separate networks can use a Unix domain socket.
Set `MOSETTA_RT_TELEMETRY_SOCKET` on the host to an absolute path such as
`/run/ingest/events.sock`. The filename must be `events.sock`. Give the
collector its own private directory, mount that directory read-only in the
runtime and grant its user permission to connect. Mounting the directory
lets the runtime see a replacement socket after a collector restart.
Keep the loopback URL above as the logical HTTP origin. The socket path
stays outside guest bindings. Invalid socket configuration prevents startup.
If the socket is unavailable, delivery fails without a TCP retry.

Event ingestion accepts only `POST /v1/server` from a top-level
`sys:platform` invocation with the matching secret. It accepts the literal
loopback addresses `127.0.0.1` and `[::1]`. The configured URL can include
the exact server endpoint. Project calls, nested invocations and other
system roles do not receive this permission. Other destinations retain
the normal fetch policy.

Each batch is limited to 512 KiB and two seconds. Only JSON and the
ingest credential are sent. The transport ignores proxies, rejects redirects
and discards response headers and bodies. A refused batch does not fail
the page. The platform flushes traces via `waitUntil` without a recurring
timer. Confirm delivery by matching a page's `X-Mosetta-Trace-Id` to a
stored event. Keeping the response header does not guarantee delivery.

When the host supplies `TELEMETRY` to a dynamic worker, the guest's
`emit` method returns events to that invocation's loader. The host assigns
the project and trace identifiers. The channel closes at response headers,
before streaming the response body or waiting for background work. Up to
64 entries are examined and at most 64 KiB of event JSON can accompany one
reply. Oversized or invalid entries and reports that do not fit the remaining
completion budget can be dropped. No event metadata travels in HTTP headers.

Reading from the installed telemetry palette requires a separate, live
`CallerOutbound` grant issued by `sys:platform` to the owning project.
The permitted operations are `GET /v1/palette/schema`,
`GET /v1/palette/pipeline` (optional `from` and `q`), and
`POST /v1/palette/query`. Each callback can forward its exact request once.
It cannot change the project, operation or body, or pass the permission to
another worker. A generic invocation grant does not authorize a collector read.
The host supplies the project header and credential and rejects redirects.
The query body is limited to 96 KiB. The response is limited to 4 MiB or
the smaller host or invocation limit. The request timeout is 15 seconds,
subject to the invocation deadline. Only the status and payload return
to the caller with JSON and no-store headers.

Updating the `sys:platform` ingest secret through the private control plane
invalidates that module's warm contexts. Requests already running may lose
a batch that still carries the old credential. Keep the persisted environment
in sync for restarts. Changing the destination requires a restart.

## Client addresses

Direct deployments use the socket address for rate limits, application
requests and reverse proxying. Set `MOSETTA_RT_TRUSTED_PROXY_IPS` only when
a trusted proxy removes both incoming client address fields and supplies its
own verified address. Use a comma-separated
list of exact immediate peer IP addresses. The default list is empty.
A replica behind a primary should list the primary's private address.
A trusted peer can supply one IP in `X-Real-IP` or `X-Forwarded-For`. When
both are set, their IPs must match. Invalid, conflicting or repeated values
return HTTP 400. Forwarded cluster requests from a trusted proxy require
an address. The host supplies the
same canonical IP in both headers for dynamic requests.

## Peer admission and shutdown

For a primary with configured `MOSETTA_BALANCER_PEERS`, set
`MOSETTA_RT_PEERS_START_PAUSED=1` and an explicit `MOSETTA_RT_CONTROL_TOKEN`
to start with local routing on every restart. On the internal listener, use
authenticated `GET /__mosetta_rt_control__/peer-routing` to inspect state and
`POST` with exactly `{"enabled":false}` or `{"enabled":true}` to close or open
admission for all configured peers. Opening respects normal health and
replication checks. The response reports `enabled` and `inflight`. Wait for
closed admission and zero proxied responses, then check the replica's active
grants for background work before stopping it.

`MOSETTA_RT_DRAIN_MS` bounds graceful completion after shutdown begins. The
default is 5000 ms. Allow the service manager more time for final cleanup.
An incomplete drain returns a nonzero process exit code. Reconcile writes that
lost their acknowledgement before retrying. `mosetta-rt version --json`
reports V8, peer routing, drain exit status and trusted proxy IP support.

## Release paths and benchmarks

Run `bash packages/runtime-host/native/build-release.sh` from the repository root
to use the CI release flags. Rust source locations use `/mosetta` and `/cargo`
in place of machine-specific prefixes. Identical output also depends on the
toolchain, native libraries and platform.

Both `bench-stage2` and `bench-stage3` build fixtures from a source checkout.
Use `--repo-root <directory>` to select it explicitly. Otherwise the binary
looks for a checkout containing itself, then one containing the working directory.
A standalone executable can still run `serve` and `selftest` without a checkout.

## Local HTTPS load experiment

From the repository root, build the release binary and use an unused output
filename. Each run appends per-request measurements and health counters without
request or response bodies. The workload uses local TLS, the three production
platform bundles and seeded test sites. All listeners use loopback and dynamic ports.

```bash
bash packages/runtime-host/native/build-release.sh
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

### Verifying a rollout

For the project preference and registry migration, see the [owner endpoint](../host-platform/README.md).
Use compatible bundles and runtimes, and verify the policy on both a cold and a warm loader.
Routing compares the deployment revision, live peer data and reported database positions before
preferring a warm reader. A policy first discovered during dynamic rendering is enforced by the loader.
Replicating SQL does not replicate object files. Do not add a reader to the pool until it can read
the correct private code and site content. Verify with a real rendered page on each node.

The engine retains at most 64 compiled Wasm modules (16 MiB of input) and at most eight per
quota owner (4 MiB). Modules over the owner limit work uncached. The engine shares compiled
code between isolates. Instances, globals and memory are created by the application in its context.
Monitor `wasm_cache_hits`, `wasm_cache_misses`, `wasm_cache_evictions`,
`wasm_cache_entries` and `wasm_cache_wire_bytes` together with RSS. Compiled machine code
and active instances consume additional memory.

Use `MOSETTA_BENCH_SPLIT=1` to set isolated contexts on five of the ten synthetic sites.
`MOSETTA_BENCH_ROUNDS` repeats all selected phases on the same process. For a 24-hour
minimum, use the mixed profile, 1440 rounds, 10000 ms per phase, 18 requests per second
and SSO. Save to a new private NDJSON file. Use
`node packages/runtime-host/scripts/reportRuntimeLoad.mjs --phases <path>` to stream
per-phase CSV, including descriptor counts on Linux. The aggregate mode is for short runs.

On a multi-node installation with primary-owned files, give a replica
`MOSETTA_RT_OBJECT_PRIMARY=<private-primary-ip>:<internal-port>` over a private
encrypted link. Use the existing S3 credentials, region and bucket names on both
nodes. Only system STORE reads are delegated. The reader signs each request,
refuses redirects and never writes a shadow copy. A replica cannot write through
STORE. The primary's private listener serves signed GET and HEAD requests for
the four deployment buckets on the reserved host `rt-objects.internal`. Do not
expose this listener to public traffic. A replica without a reachable reader stays
out of the read pool. Check `storage.ready`, SQL replication, the routing revision
and actual SSR on each host. Publish static content through the primary.

### Replication across writer restarts

Opening a writable SQLite namespace starts a new WAL history with an opaque
generation number. Compare LSNs only within one generation. A restarted writer
can reach the previous LSN while holding different pages. Followers fetch a
fresh snapshot on a generation change, even when no new frames are available.
Budget disk space, bandwidth and restart time for these snapshots.

Drain replicas before switching writer versions. Use the matching replication
and routing code throughout the cluster before resuming reads. A writer with
generation information excludes older reports that lack it. An LSN of zero
still requires the database to be present. Internal heartbeats carry database
positions and generations together. Large reports travel only in heartbeat
bodies. Public health responses omit database names. Check top-level
`ready` and perform a read before admitting traffic.

Incremental backups require a live base snapshot from the same writer history.
After a restart, handoff or namespace reopen, take a new full backup if
`backup_wal_delta` returns `wal_history_unavailable`. Existing complete
snapshots remain independently restorable. Verification and restore reject
missing or overlapping WAL ranges, generation mismatches and frames that
disagree with their manifest.
