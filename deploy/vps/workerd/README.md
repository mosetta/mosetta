# VPS workerd executor

The single image and the source Compose stack run the existing VPS handler on Node 24 with [@mosetta/isolate](../../../packages/isolate/README.md). The single supervisor binds the Node host to loopback. Compose uses MOSETTA_WORKER_BIND=0.0.0.0 on the private network. The Docker service name `edge-runtime` is unchanged.

## Build and test

Build from the repository root with Docker BuildKit. Use the same Dockerfile for both images. Choose a native builder for the target CPU. With no external context the build compiles the pinned upstream workerd revision with the [CPU patch](../../../packages/isolate/native/cpu.patch) and tests the resulting binary. See the [build notes](../../../packages/isolate/native/README.md).

```sh
docker buildx build --load -f deploy/vps/single/Dockerfile --target runtime -t mosetta-runtime:local .
docker buildx build --load -f deploy/vps/single/Dockerfile -t mosetta-single:local .
```

For a prebuilt Linux executable, prepare an architecture directory using a trusted builder. For example, on Linux arm64 run the following commands. Use `amd64` for x86-64. The context must contain a directory per target architecture with workerd, workerd.sha256 and workerd.guard.

```sh
export OUTPUT_DIR="$PWD/../native/arm64"
bash packages/isolate/native/build.sh fastbuild
docker buildx build --load -f deploy/vps/single/Dockerfile \
  --build-context workerd-native="$PWD/../native" -t mosetta-single:local .
export MOSETTA_WORKERD_BINARY="$OUTPUT_DIR/workerd"
export MOSETTA_WORKERD_SHA256="$(cut -d' ' -f1 "$OUTPUT_DIR/workerd.sha256")"
node --test --test-concurrency=1 packages/isolate/test/*.test.mjs deploy/vps/single/*.test.mjs
```

The packaged host reads the bundled digest. An override requires an absolute MOSETTA_WORKERD_BINARY path and a trusted MOSETTA_WORKERD_SHA256 digest. Supply the executable and sibling .guard on a read-only mount. Shared workerd processes are unsuitable as the sole security boundary for mutually untrusted tenants. Apply external resource, network and filesystem isolation.

## Reverse proxy connections

The Node host keeps idle HTTP connections for 135 seconds so Caddy can retire its
upstream connections first. Keep a custom proxy's idle timeout below this value.
See [Caddy HTTP transport](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#the-http-transport)
and [Node HTTP server timeouts](https://nodejs.org/docs/latest-v24.x/api/http.html#serverkeepalivetimeout).
A disconnected caller that aborts execution is recorded as 499. An unrelated
loader failure remains a 502, including when the client has already disconnected.

## Configuration

| Optional variable | Default | Scope |
| --- | ---: | --- |
| MOSETTA_WORKERD_PROCESSES | 2 | Maximum live processes |
| MOSETTA_WORKERD_CPU_MS | 750 | CPU time per ordinary request |
| MOSETTA_WORKERD_STARTUP_CPU_MS | 2500 | Separate CPU time per module startup |
| MOSETTA_WORKERD_MEMORY_MB | 128 | Per dynamic isolate, MiB |
| MOSETTA_WORKERD_MAX_WARM | 8 | Named workers per process |
| MOSETTA_WORKERD_MAX_REQUESTS_PER_PROCESS | 8192 | Stop assigning calls, then replace the idle process |
| MOSETTA_WORKERD_MAX_SUBREQUESTS | 50 | Global fetch calls per invocation, separate from scoped RPC |
| MOSETTA_WORKERD_MAX_ACTIVE | 16 | Active calls per process, including streams |
| MOSETTA_WORKERD_PROJECT_COPIES | 0 | Set to 1 to reuse multiple isolated copies of a published project worker on concurrent requests |
| MOSETTA_WORKERD_TIMEOUT_MS | 60000 | Wall time through stream completion |

Enable project copies only on hosts where applications can run on multiple instances. Module globals are local to each copy and may disappear after an interruption. Keep durable application state in storage. Each copy consumes a warm slot. Copies of a published SSR worker or custom action stay within the original project and code version. Each invocation keeps its own grants and outbound budget. The switch leaves preview workers, overrides and privileged profiles unchanged.

Trusted code publishing and assistant operations inherit the existing VPS extended timeouts and CPU ceilings. Explicit CPU and time settings cap them as well. The host resolves these settings from trusted worker identities. Each resource profile needs a compatible process. When all slots are occupied, new work may receive 503 with Retry-After. A guest hitting a resource limit before response headers normally receives 546. A cutoff after headers can interrupt the stream. Requests with possible side effects are never retried automatically.

To roll back, restore the previous image and matching Compose configuration. No runtime switch enables Deno in the new image. This change introduces no data migration. A failed runtime check blocks startup so an operator can diagnose it.

## Optional local CPU diagnostics

Set `MOSETTA_VPS_LOCAL_PROFILE=1` on a diagnostic node to arm a single 20-second sample per process. The default is off. The host creates a private `mosetta-profile-*` directory under the temporary directory. From inside the container, create an empty file named `start` there. Read `summary.json` once it appears. Remove the files after use. The host does not open an inspector port.

The summary reports the executable bundle digest, numeric source positions, runtime categories, active calls, warm slots and rotations. Leaf counts identify the sampled work. Caller counts attribute a sample to its closest host frame where available. Both views count the same samples. Match positions only against the exact bundle and keep measurements with profiling enabled separate from capacity results. No user code, project identifiers or raw profiles are exported.

## Limits of this candidate

- The CPU counter covers time on the executing thread while inside JavaScript scopes. Timers, work on other threads and most compilation are outside that budget. Native calls can delay interruption. The process also applies a separate budget to each trusted dispatcher invocation. The memory threshold can be exceeded before collection. Use a machine-level memory budget and size the pool for cold and concurrent workers.
- User code and the host communicate through WorkerEntrypoint bindings and private Unix sockets. Request grants expire at EOF, cancellation, timeout or disposal. Code, static environment and static outbound bindings share the named worker lifetime. Use a unique immutable name for each authority and code version. Keep request-specific credentials in invocation bindings.
- The module graph and request metadata are limited to 16 MiB and 2 MiB after serialization. The main HTTP path streams. Outbound request bodies are buffered up to 4 MiB and capability arguments up to 8 MiB after serialization. WebSocket upgrades and background work that needs request credentials after response completion require additional support.
- Named workers stay in workerd until an abort or process rotation. This host rotates idle processes at capacity. For each upstream update, inspect changes to LimitEnforcer, Worker startup, workerLoader, and V8, then repeat both native builds, the native stress tests, application parity and recovery tests on the intended machines.
