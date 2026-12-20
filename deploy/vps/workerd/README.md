# Experimental workerd executor for single VPS

The default single VPS image runs Supabase Edge Runtime. The alternative runs the existing VPS handler in Node 24 and starts a bounded pool of patched workerd processes. Use a disposable installation with trusted fixtures. A shared process provides no security boundary between mutually untrusted tenants. Keep the executable on a trusted read-only mount and apply external process, filesystem and network isolation.

## Building the executor

Run `bash deploy/vps/workerd/build.sh check` to validate the pinned Cloudflare tag, revision and patch. The patch targets [workerd 1.20261217.1](https://github.com/cloudflare/workerd/tree/v1.20261217.1) and uses the upstream [Apache 2.0 licensed code](https://github.com/cloudflare/workerd/blob/v1.20261217.1/LICENSE).

Run `bash deploy/vps/workerd/build.sh` on the target architecture with Node 24, Git, curl, a SHA-256 utility and the upstream build prerequisites. The script downloads the specified Bazel release, checks its digest, builds a diagnostic executable and exercises it with the Node loader. Set `JOBS` to limit parallel compiles. The script prints the temporary build directory. Keep the executable and its `workerd.sha256` file together. Remove the temporary build directory after saving both. The optional `release` mode selects upstream optimization flags and requires its own qualification.

The standalone binary supports `MOSETTA_CPU_MS` for stateless calls and `MOSETTA_STARTUP_CPU_MS` for module evaluation. If absent, the second inherits the first. An absent request limit or an explicit zero disables the corresponding budget. The Node host requires positive budgets and checks for both controls before startup.

## Selecting the runtime

Build the single VPS image from this checkout. Mount the matching Linux executable read-only at `/opt/mosetta/workerd`. Set the following variables on the container using your recorded digest.

```sh
MOSETTA_VPS_RUNTIME=workerd
MOSETTA_WORKERD_BINARY=/opt/mosetta/workerd
MOSETTA_WORKERD_SHA256=<64 lowercase hex characters>
```

With those variables set to the local path and digest, verify the mounted artifact from a checkout with `node --test deploy/vps/single/workerd-loader.test.mjs`. Without a binary only the transport and rejection checks run. Run `node --test deploy/vps/single/workerd-entry.test.mjs deploy/vps/single/supervisor.test.mjs` to check the HTTP entrypoint and supervisor.

| Optional variable | Default | Scope |
| --- | ---: | --- |
| MOSETTA_WORKERD_PROCESSES | 2 | Maximum live processes |
| MOSETTA_WORKERD_CPU_MS | 750 | CPU time per ordinary request |
| MOSETTA_WORKERD_STARTUP_CPU_MS | 2500 | Separate CPU time per module startup |
| MOSETTA_WORKERD_MEMORY_MB | 128 | Per dynamic isolate, MiB |
| MOSETTA_WORKERD_MAX_WARM | 8 | Named workers per process |
| MOSETTA_WORKERD_MAX_ACTIVE | 16 | Active calls per process, including streams |
| MOSETTA_WORKERD_TIMEOUT_MS | 60000 | Wall time through stream completion |

Trusted code publishing and assistant operations inherit the existing VPS extended timeouts and CPU ceilings. Explicit CPU and time settings cap them as well. The host resolves these settings from trusted worker identities. Each resource profile needs a compatible process. When all slots are occupied, new work may receive 503 with Retry-After. A guest hitting a resource limit before response headers normally receives 546. A cutoff after headers can interrupt the stream. Requests with possible side effects are never retried automatically.

To roll back, remove the three runtime variables and restart the container with its original configuration. Rollback requires no data migration. A failed runtime check blocks startup so an operator can diagnose it.

## Limits of this candidate

- The CPU counter covers time on the executing thread while inside JavaScript scopes. Timers, work on other threads and most compilation are outside that budget. Native calls can delay interruption. The process also applies a separate budget to each trusted dispatcher invocation. The memory threshold can be exceeded before collection. Use a machine-level memory budget and size the pool for cold and concurrent workers.
- User code and the host communicate through WorkerEntrypoint bindings and private Unix sockets. Request grants expire at EOF, cancellation, timeout or disposal. Code, static environment and static outbound bindings share the named worker lifetime. Use a unique immutable name for each authority and code version. Keep request-specific credentials in invocation bindings.
- The module graph and request metadata are limited to 16 MiB and 2 MiB after serialization. The main HTTP path streams. Outbound request bodies are buffered up to 4 MiB and capability arguments up to 8 MiB after serialization. WebSocket upgrades and background work that needs request credentials after response completion require additional support.
- Named workers stay in workerd until an abort or process rotation. This host rotates idle processes at capacity. For each upstream update, inspect changes to LimitEnforcer, Worker startup, workerLoader, and V8, then repeat both native builds, the native stress tests, application parity and recovery tests on the intended machines.
