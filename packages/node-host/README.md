# @mosetta/node-host

The Node adapter used by the Mosetta CLI and VPS host. It maps platform bindings to a fixed method list and groups warm isolates by site. For arbitrary JavaScript use [@mosetta/isolate](../isolate/README.md) directly.

## Install a native executor

Download the matching artifact from a **trusted** native workflow run and extract it. Use the SHA-256 values from the trusted build log, independently of the files you extracted. Linux x64 uses the amd64 directory. Linux arm64 uses arm64. Apple silicon uses darwin-arm64 and omits the guard argument.

```sh
mosetta-install-workerd ./amd64 "$WORKERD_SHA256" "$GUARD_SHA256"
mosetta-install-workerd ./darwin-arm64 "$WORKERD_SHA256"
```

From a source checkout use `node packages/node-host/src/install.mjs` in place of the installer command. The installer copies verified executables under ~/.mosetta/native and atomically switches the selected build. To roll back, install a previous trusted build again. Alternatively set MOSETTA_WORKERD_BINARY to an absolute path and MOSETTA_WORKERD_SHA256 to its digest. On Linux supply the adjacent trusted workerd.guard as well. The loader checks the patched executable before spawning it. Never use an untrusted installer, artifact or writable mount shared with guest code.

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

By default the host stops assigning work to a process after 8192 invocations.
A replacement starts once capacity is available. Active streams and grants survive
until the caller finishes, cancels or reaches the deadline. The pool can return
503 while all processes drain. Set maxRequestsPerProcess to tune this trade-off.
Named workers lose their module state when replaced. Keep durable state in storage.
