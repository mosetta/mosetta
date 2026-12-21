# @mosetta/isolate

Run JavaScript modules from a Node.js process. Supply source text, choose resource budgets and call exported functions or stream HTTP responses. No Cloudflare account, Mosetta server, worker entry file or application-owned dispatcher is required.

## Try it locally

Use Node.js 22.18 or later. The default engine runs workerd on Linux x64 or arm64 with glibc 2.34+, or macOS 14+ arm64. For Docker, use a glibc-based image such as `node:24-slim`. On Windows you can run trusted code directly with `engine: 'node'` or `engine: 'auto'`. For workerd on Windows install Linux Node.js and the package inside WSL2.

```sh
npm install @mosetta/isolate
```

npm selects the matching optional package with a patched workerd. Installation works with `--ignore-scripts`. Keep optional dependencies enabled and install on the target platform. The default engine resolves this package automatically. The installation directory must allow execution. On minimal Linux images without a system CA store, the child uses the root certificates bundled with Node.js.

```js
import { IsolatePool } from '@mosetta/isolate';

const pool = new IsolatePool();
try {
  const calculator = await pool.create({
    source: `
      export function calculate(a, b) { return a + b }
      export function fetch(request) { return new Response(request.body) }
    `,
    limits: { cpuMs: 100, memoryMb: 64, timeoutMs: 5000 },
  });
  console.log(await calculator.call('calculate', 10, 20)); // 30
  console.log(await calculator.batch([['calculate', 1, 2], ['calculate', 4n, 5n]])); // [3, 9n]
  const reply = await calculator.fetch(new Request('https://example.test/', { method: 'POST', body: 'hello' }));
  console.log(await reply.text()); // hello
  await calculator.dispose();
} finally {
  await pool.dispose();
}
```

## Selecting a runtime

```js
import { IsolatePool } from '@mosetta/isolate';
import { createLoader, resolveEngine } from '@mosetta/isolate/loader';

console.log(resolveEngine('auto')); // 'workerd' or 'node'
const pool = new IsolatePool({ engine: 'auto' });
const loader = createLoader({ engine: 'node' });
console.log(pool.engine, loader.engine);
await Promise.all([pool.dispose(), loader.dispose()]);
```

| `engine` | Selection |
| --- | --- |
| `'workerd'` (default) | Require a verified native executable. |
| `'node'` | Use Node.js worker threads for trusted local code. No native package is needed. |
| `'auto'` | Use workerd on supported hosts. Use Node.js on other platforms. Only select this for trusted code. |

`auto` never switches engines after a missing package, invalid configuration, checksum failure or startup error. Setting a native path or digest also selects workerd in automatic mode, including on unsupported hosts. Explicit `node` ignores native environment variables and rejects constructor overrides for the binary. `resolveEngine()` reports the platform and environment decision without opening a worker. The pool or loader exposes the selected engine via `.engine`.

Both engines expose the same pool operations, request bindings, cancellation and lifecycle. The loader entry point also exports `WorkerdLoader` and `NodeWorkerLoader` for direct use.

### Native executable

Workerd uses the first configured source in this list.

1. Constructor options `binary` and `sha256`, for example `new IsolatePool({ binary, sha256, processes: 2 })`.
2. The environment variables `MOSETTA_WORKERD_BINARY` and `MOSETTA_WORKERD_SHA256`.
3. The platform package pinned by this release.

Always set the path and its 64-character hexadecimal SHA-256 digest together. Incomplete overrides fail immediately. The loader never downloads binaries or runs a package manager. If you bundle a Node application, keep `@mosetta/isolate` external so its JavaScript modules and platform package remain available.

Before the first process starts, the loader checks the workerd digest and both CPU patch markers. For npm packages it also verifies the package name and version and the Linux `workerd.guard` digest. It checks file identity again before launching each process. Keep executables on trusted storage that guests cannot modify.

## Choosing the API

- `create({ source, name?, limits?, fresh? })` loads a self-contained JavaScript ES module and probes it before resolving. Repeated labels have independent state. A warm instance can be lost on process rotation or an error. With `fresh: true`, initialization runs at the probe and again on each operation. Keep initialization free of side effects.
- `call(name, ...args)` and `batch([[name, ...args], ...])` copy values into and out of the selected runtime. Supported values include finite numbers, booleans, strings, null, undefined, bigint, plain records, dense arrays, ArrayBuffer and Uint8Array. The runtime chooses the encoding per value. Callers pass ordinary JavaScript values and retain ownership of their buffers. A batch shares a CPU budget and executes in order, stopping at the first error. Earlier side effects remain. Each direction has a 1 MiB budget for the entire batch, with up to 1024 calls. The budget counts tagged JSON bytes including the base64 equivalent for binary values, even when their actual transfer is smaller. Use streaming HTTP for larger bodies.
- `fetch(request)` uses the named fetch export or default.fetch. HTTP bodies stream through private Unix sockets on workerd and transferable Web Streams on Node. Headers and status are reconstructed. Consume or cancel every response body to release its slot. Use the request signal for cancellation. Large payloads belong here. An HTTP POST cannot select function dispatch.
- The high-level API grants no outbound network by default. Explicit host capabilities are described below. Hosts that provide services can import `createLoader` from `@mosetta/isolate/loader`. It accepts a module graph, a host policy and explicit binding types. Key each immutable version and its static authority separately. Request bindings expire on completion, cancellation or deadline.
- `pool.snapshot()` reports workers, active calls, grants and failures. Both handles and pool support `await using` on compatible hosts. Dispose the pool to terminate threads or close sockets, remove temporary directories and reap children. The Linux native engine installs a parent death signal before exec. A hard crash can leave temporary directories. On macOS supervise the process tree externally for abrupt termination.

## Host capabilities

Pass a record of functions to `capability()`. Implementations stay in Node. Each invocation gets a fresh reference to the allowed methods. The guest cannot select a different project by passing an identifier to the host. Bind the intended resource in your host functions and validate arguments there.

```js
import { capability, IsolatePool } from '@mosetta/isolate';

await using pool = new IsolatePool();
const notes = new Map([['welcome', 'Hello']]);
const reader = capability({
  read(key) { return notes.get(key); },
});

const worker = await pool.create({
  capabilities: { notes: reader },
  source: `
    export function lookup(key) {
      return this.bindings.notes.read(key);
    }
    export async function fetch(request, env, ctx) {
      const text = await ctx.props.bindings.notes.read('welcome');
      return new Response(text);
    }
  `,
});
console.log(await worker.call('lookup', 'welcome')); // Hello
```

Use ordinary function exports for `this.bindings`. Arrow functions have lexical `this`. Arguments to `call` and `batch` are unchanged. A batch shares one set of grants. The `capabilities` option also accepts a record of methods per binding directly. Configuration at creation applies to every invocation on this handle. Use the loader below when grants depend on the caller.

### Per-request grants

```js
import { WorkerdLoader, capability } from '@mosetta/isolate/loader';

await using loader = new WorkerdLoader();
const stub = loader.get('notes:v1', () => ({
  mainModule: 'main.js',
  modules: {
    'main.js': `export default {
      async fetch(req, env, ctx) {
        return Response.json(await ctx.props.bindings.reader.list());
      }
    }`,
  },
}));
const reader = capability({ list: () => ['welcome'] });
const entry = stub.getEntrypoint(undefined, { props: { bindings: { reader } } });
const response = await entry.fetch(new Request('https://notes.invalid/'));
console.log(await response.json());
```

- A token is local to the package instance. It cannot be reconstructed by copying its fields. Only own, enumerable functions in a plain record can be exposed. Use ASCII JavaScript identifiers for method names. Object prototype names, `then`, `ctx`, `env` and reserved worker handlers are rejected. The special `fetch` method accepts a Request and returns a Response. Other methods exchange data values and may also return a Response.
- Lower-level hosts with existing service objects can specify `bindingMethods(name)` returning an explicit list of permitted methods. For an explicit token, a list narrows the available methods. A null result leaves explicit tokens intact and grants no methods on plain data. The older `bindingType` option remains available for compatibility.
- The broker checks the method and the live grant again after reading arguments. Access ends on response completion, cancellation, timeout or disposal. Already started side effects are not rolled back. Consume or cancel every response body. Only keep immutable authority in static outbound bindings.
- Await operations needed for correctness. For short notifications submitted just before returning, a loader can opt in to `flushBindings: ['audit']`. It waits for already submitted calls on those bindings before returning headers. This adds latency and does not guarantee completion of arbitrary future work scheduled via waitUntil. Leave streaming services out of this list.

## Limits

| Option | Default | Scope |
| --- | ---: | --- |
| processes | 2 | Maximum number of workerd children |
| maxWarm | 8 | Named keys per child before idle rotation |
| maxActive | 16 | In-flight operations per child, including streams |
| perSite | 8 | Concurrent operations per handle or host grouping |
| cpuMs | 750 | CPU for a request or batch |
| startupCpuMs | 2500 | Separate module startup budget |
| memoryMb | 128 | V8 memory setting per dynamic isolate |
| timeoutMs | 60000 | Wall clock through stream completion |

Pool limits provide defaults. The trusted caller can override the four resource settings per handle. On workerd each CPU, startup and memory profile needs a compatible child. An idle process may be replaced to accommodate a different profile. Saturation returns HTTP 503. Repeated resource failures trigger a cooldown (two hits in a minute, 30 seconds by default). A cutoff before headers generally returns 546. A late cutoff interrupts the stream. Function calls reject on errors. Interrupted calls are never automatically replayed.

### Node worker threads

Node starts one thread per module graph on first use. Warm graphs are cached in least-recently-used order up to `processes * maxWarm` keys. The pool admits up to `processes * maxActive` operations overall and up to `maxActive` on one thread. A fresh call gets a dedicated thread. Eviction lets active streams finish. A timed-out thread, a CPU overrun or a heap failure can interrupt concurrent requests that share the same thread.

Node uses the worker's old-generation heap setting. CPU accounting uses thread CPU time when available, with active event-loop time as the fallback. The host samples the thread during startup and requests so it can terminate a synchronous loop. Concurrent invocations on a warm thread share its CPU counter. The separate wall deadline also covers I/O.

**Trusted code only.** Worker threads share the host process. The module loader resolves in-memory JavaScript and declared WebAssembly, blocks dynamic WebAssembly compilation and limits direct `process.env` access to `NODE_ENV`. By default the loader exposes no Node built-ins or outbound fetch service. A host may grant specific `node:` imports using `node.allowedNodeBuiltins`, or supply a fetch implementation via `setPublicFetch` or `globalOutbound`. These controls help identify portability problems. They cannot isolate hostile code.

### Native workers

Node starts workerd as a child process. A small trusted Worker inside workerd handles dynamic loading and capability forwarding. Small request envelopes travel with the request. Larger ones use a private callback socket. The host does not share JavaScript objects or mutable memory with workerd. A single message can combine tagged JSON with raw binary fields. The encoding is private to the package. Calls are never merged or replayed to change encodings. Each batch result is captured before running the next function.

**Isolation boundary.** This uses experimental dynamic loading and a downstream CPU patch. CPU accounting covers time on the executing thread in JavaScript scopes. Native calls can delay interruption. V8 memory accounting allows transient overshoot and excludes other process memory. Use external CPU, memory, filesystem and network restrictions. Separate mutually untrusted tenants at the OS boundary. Do not rely on a shared process alone for hostile code.

## Custom builds

To build locally, use the [workerd build prerequisites](https://github.com/cloudflare/workerd/tree/v1.20261217.1), Git, curl and a SHA-256 utility. Linux also needs a C compiler and static libc. Run these commands from the package directory.

```sh
export OUTPUT_DIR="$HOME/.local/lib/mosetta-isolate"
bash native/build.sh fastbuild
export MOSETTA_WORKERD_BINARY="$OUTPUT_DIR/workerd"
export MOSETTA_WORKERD_SHA256="$(cut -d' ' -f1 "$OUTPUT_DIR/workerd.sha256")"
```

For custom Linux builds, deploy the sibling `workerd.guard` from the same trusted build. Verify it separately when provisioning the system. The explicit workerd digest covers only workerd. See the [build notes](./native/README.md) for reproducibility and upgrade checks.

## Docker

For a standalone Node application, use the package directory as the Docker context.
Prepare a trusted native directory with amd64/ or arm64/ containing workerd, workerd.guard
and workerd.sha256. Keep the executable and guard from the same trusted run.

```sh
docker buildx build --load --build-context workerd-native=/trusted/linux \
  -f native/Dockerfile -t isolate-node:local .
docker run --rm --init --read-only --tmpfs /tmp:rw,size=128m --network none \
  -v "$PWD/example.mjs:/app/example.mjs:ro" isolate-node:local example.mjs
```

The entrypoint runs Node as the node user with MOSETTA_WORKERD_BINARY and
MOSETTA_WORKERD_SHA256 set. Both constructors read these variables automatically.
The package lives in /app/node_modules. Mount the script without masking this directory.
