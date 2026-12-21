# @mosetta/dev-runtime

The CLI defaults to `--runtime auto`. The host selects workerd on supported systems and
Node worker threads elsewhere, including Windows. Both use local SQLite through
`@mosetta/sql/sqlite`, preserving existing project databases. The Node engine is for
trusted local code only. Its limits are approximate.

- `NodeWorkerLoader` adapts the portable engine in `@mosetta/isolate` to existing dev diagnostics.
- `openLocalDevProfile` owns the writer lock, store registry and one-time browser login file.
- `startDevServer`: single-port `node:http` dev server with `node:sqlite`-backed local content, project memory, secrets, app `DATABASE`, static/S3 serving, echo translator, and SSE live reload.

`mosetta import <file.tar.gz> --local --root <checkout>` installs an archive in a separate
managed profile. `mosetta dev --root <checkout>` serves that profile with the checkout's app
code and tile dependencies. The local developer can access the restored scopes, role catalogue,
project memory and private media after opening the developer session link. Archives with an
application SQL dump require Node 24.10 or later.

## Bundling a local host

Use the `installedHostPackages` plugin from `@mosetta/dev-runtime/esbuild` for
a temporary esbuild bundle running on the current machine. It leaves the host
packages at their installed locations so workers can load their adjacent modules.
For a portable distribution keep the host packages external and install them on
the target machine.

## Loader ownership

`createMemoryDevRuntime()` keeps the diskless Node profile for programmatic use. The other
programmatic entry points also use `NodeWorkerLoader` when given no executor. A host can
supply an `IWorkerLoader` to `createDevRuntime`, `createMemoryDevRuntime` or `startDevServer`.
The caller owns an injected loader, including cleanup if startup fails.

The CLI passes the selected engine to `startDevServer`. The server uses `@mosetta/node-host` for binding policy and public HTTP. The server waits for the
loader to become ready before binding the port and disposes it on failure or close. Native
execution needs an executable and temporary Unix sockets. CPU, memory, wall-clock and
subrequest limits feed the same diagnostics as the Node profile. Native V8 memory limits
apply per isolate and do not bound total process memory. The native profile defaults to 750 ms
of CPU per request, 128 MiB of isolate memory, a 30 s deadline and 50 outgoing fetches.
`MOSETTA_DEV_MAX_CPU_MS` overrides the CPU default. Explicit `limits.maxCpuMs` wins over it.

An absent `globalOutbound` uses the runtime default. An explicit `null` disables the guest's global fetch, including during module evaluation. An explicit fetch service supplies the transport. Applications continue to receive capabilities via the per-invocation bindings.
