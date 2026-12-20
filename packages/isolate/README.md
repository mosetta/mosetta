# @mosetta/isolate

Run JavaScript modules from a Node.js process. Supply source text, choose resource budgets and call exported functions or stream HTTP responses. The package has no npm runtime dependencies. It requires a separate, patched workerd executable. No Cloudflare account, Mosetta server, worker entry file or application-owned dispatcher is required.

## Try it locally

Use Node 24 and a native build for the current host. From this package directory run the following commands. The first compilation needs the [workerd build prerequisites](https://github.com/cloudflare/workerd/tree/v1.20261217.1), Git, curl and a SHA-256 utility. Linux also needs a C compiler and static libc. Allow space for Bazel and V8. There is no binary download during npm installation.

```sh
export OUTPUT_DIR="$HOME/.local/lib/mosetta-isolate"
bash native/build.sh fastbuild
export MOSETTA_WORKERD_BINARY="$OUTPUT_DIR/workerd"
export MOSETTA_WORKERD_SHA256="$(cut -d' ' -f1 "$OUTPUT_DIR/workerd.sha256")"
```

Install the local package archive in an ESM application. Keep the executable, manifest and Linux sibling `workerd.guard` on trusted, read-only storage. Record the expected workerd digest when building the artifact. The guard is a trusted executable and is not included in that digest.

```js
import { IsolatePool } from '@mosetta/isolate';

const pool = new IsolatePool({
  binary: process.env.MOSETTA_WORKERD_BINARY,
  sha256: process.env.MOSETTA_WORKERD_SHA256,
  processes: 2,
});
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

## Choosing the API

- `create({ source, name?, limits?, fresh? })` loads a self-contained JavaScript ES module and probes it before resolving. Repeated labels have independent state. A warm instance can be lost on process rotation or an error. With `fresh: true`, initialization runs at the probe and again on each operation. Keep initialization free of side effects.
- `call(name, ...args)` and `batch([[name, ...args], ...])` copy values across a process boundary. Supported values include finite numbers, booleans, strings, null, undefined, bigint, plain records, dense arrays, ArrayBuffer and Uint8Array. The runtime chooses the encoding per value. Callers pass ordinary JavaScript values and retain ownership of their buffers. A batch shares a CPU budget and executes in order, stopping at the first error. Earlier side effects remain. Each direction has a 1 MiB budget for the entire batch, with up to 1024 calls. The budget counts tagged JSON bytes including the base64 equivalent for binary values, even when their actual transfer is smaller. Use streaming HTTP for larger bodies.
- `fetch(request)` uses the named fetch export or default.fetch. HTTP bodies stream through private Unix sockets. Headers and status are reconstructed. Consume or cancel every response body to release its slot. Use the request signal for cancellation. Large payloads belong here. An HTTP POST cannot select function dispatch.
- The high-level API grants no outbound network by default. Hosts that provide services can import `WorkerdLoader` from `@mosetta/isolate/loader`. It accepts a module graph, a host policy and explicit binding types. Key each immutable version and its static authority separately. Request bindings expire on completion, cancellation or deadline.
- `pool.snapshot()` reports processes, active calls, grants and failures. Both handles and pool support `await using` on compatible hosts. Dispose the pool to close all sockets, remove temporary directories and reap children. Linux installs a parent death signal before exec. A hard crash can leave temporary directories. On macOS supervise the process tree externally for abrupt termination.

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

Pool limits provide defaults. The trusted caller can override the four resource settings per handle. Each CPU, startup and memory profile needs a compatible child. An idle process may be replaced to accommodate a different profile. Saturation returns HTTP 503. Repeated resource failures trigger a cooldown (two hits in a minute, 30 seconds by default). A cutoff before headers generally returns 546. A late cutoff interrupts the stream. Function calls reject on errors. Interrupted calls are never automatically replayed.

Node starts workerd as a child process. A small trusted Worker inside workerd handles dynamic loading and capability forwarding. Small request envelopes travel with the request. Larger ones use a private callback socket. The host does not share JavaScript objects or mutable memory with workerd. A single message can combine tagged JSON with raw binary fields. The encoding is private to the package. Calls are never merged or replayed to change encodings. Each batch result is captured before running the next function.

**Isolation boundary.** This uses experimental dynamic loading and a downstream CPU patch. CPU accounting covers time on the executing thread in JavaScript scopes. Native calls can delay interruption. V8 memory accounting allows transient overshoot and excludes other process memory. Use external CPU, memory, filesystem and network restrictions. Separate mutually untrusted tenants at the OS boundary. Do not rely on a shared process alone for hostile code.

See the [build notes](./native/README.md) for reproducibility and upgrade checks.
