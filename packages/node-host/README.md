# @mosetta/node-host

The Node adapter used by the Mosetta CLI and VPS host. It maps platform bindings to a fixed method list and groups warm isolates by site. For arbitrary JavaScript use [@mosetta/isolate](../isolate/README.md) directly.

## Choose an engine

The default is strict workerd. The matching verified executable ships as an optional dependency of
`@mosetta/isolate`. Keep optional dependencies enabled. For a custom build set
`MOSETTA_WORKERD_BINARY` and `MOSETTA_WORKERD_SHA256` together and supply the matching
`.guard` on Linux. The old `~/.mosetta/native` selection is no longer read.

For trusted local projects, pass `engine: 'auto'` to select Node worker threads on unsupported
hosts, including Windows. Use `engine: 'node'` to request them explicitly. A missing or
corrupt native installation on a supported host fails startup. Read `loader.engine` to see
which implementation is running. Keep the default for production.

## Host contract

```js
import { createMosettaLoader, createPublicFetch } from '@mosetta/node-host';

const loader = createMosettaLoader({ cpuMs: 750, memoryMb: 128, maxSubrequests: 50 });
loader.setPublicFetch(createPublicFetch({ maxActive: 32 }));
try {
  await loader.ready();
  // Pass the loader to the server and keep it alive until the server drains.
} finally {
  await loader.dispose();
}
```

Public HTTP(S) uses checked DNS results and literal socket addresses. Each redirect is checked separately. By default 32 public connections per host transport are available through response completion, with a five-minute deadline. Excess requests return 429. Guest uploads have a 4 MiB limit before the host's 16 MiB ceiling. Project database and file permissions are separate per-call grants. The optional subrequest budget applies to global fetch only. Overlapping metered calls get separate temporary workers, while sequential calls can reuse the named worker. Keep external OS and container isolation for untrusted workloads.

By default the workerd host stops assigning work to a process after 8192 invocations.
A replacement starts once capacity is available. Active streams and grants survive
until the caller finishes, cancels or reaches the deadline. The pool can return
503 while all processes drain. Set maxRequestsPerProcess to tune this trade-off.
Named workers lose their module state when replaced. Keep durable state in storage.
