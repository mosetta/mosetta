# @mosetta/dev-runtime

Node hosts the Mosetta development server and its local storage. The CLI uses workerd for
application code by default. Select `mosetta dev --runtime node` for the worker-thread profile.

- `NodeWorkerLoader`: implements `IWorkerLoader` over `node:worker_threads` with LRU warm-worker pooling, `MessagePort` capability RPC + streaming SSE, and portable Cloudflare Workers and VPS intersection limits (`128 MB` heap cap, `50 ms` active CPU per request, `30 s` wall timeout, `50` external subrequests, blocked `node:*`/`cloudflare:*`/`deno:*` imports, read-only `process.env.NODE_ENV`, blocked runtime WebAssembly compilation, SSRF guard).
- `startDevServer`: single-port `node:http` dev server with `node:sqlite`-backed local content, project memory, secrets, app `DATABASE`, static/S3 serving, echo translator, and SSE live reload.

`mosetta import <file.tar.gz> --local --root <checkout>` installs an archive in a separate
managed profile. `mosetta dev --root <checkout>` serves that profile with the checkout's app
code and tile dependencies. The local developer can access the restored scopes, role catalogue,
project memory and private media after opening the developer session link. Archives with an
application SQL dump require Node 24.10 or later.

## Loader ownership

`createMemoryDevRuntime()` keeps the diskless Node profile for programmatic use. The other
programmatic entry points also use `NodeWorkerLoader` when given no executor. A host can
supply an `IWorkerLoader` to `createDevRuntime`, `createMemoryDevRuntime` or `startDevServer`.
The caller owns an injected loader, including cleanup if startup fails.

The CLI passes `createLoader` and `publicFetch` to `startDevServer`. The server waits for the
loader to become ready before binding the port and disposes it on failure or close. Native
execution needs an executable and temporary Unix sockets. CPU, memory, wall-clock and
subrequest limits feed the same diagnostics as the Node profile. Native V8 memory limits
apply per isolate and do not bound total process memory. The native profile defaults to 750 ms
of CPU per request, 128 MiB of isolate memory, a 30 s deadline and 50 outgoing fetches.
`MOSETTA_DEV_MAX_CPU_MS` overrides the CPU default. Explicit `limits.maxCpuMs` wins over it.

An absent `globalOutbound` uses the runtime default. An explicit `null` disables the guest's global fetch, including during module evaluation. An explicit fetch service supplies the transport. Applications continue to receive capabilities via the per-invocation bindings.
