# Native workerd build

The script checks out [workerd v1.20261217.1](https://github.com/cloudflare/workerd/tree/v1.20261217.1) at a pinned revision, checks forward and reverse application of the patch, verifies the Bazel download, and runs an actual CPU cutoff and recovery smoke test. The upstream [Apache 2.0 license](https://github.com/cloudflare/workerd/blob/v1.20261217.1/LICENSE) and third-party distribution obligations apply to the binary. The npm archive contains only sources.

Run `bash native/build.sh check` from the package directory for patch applicability alone. Set `OUTPUT_DIR` to an absolute destination for a build. Use `JOBS` to control compiler parallelism. Default fastbuild uses diagnostic optimization. Release flags require independent qualification. The script prints the temporary checkout and cache location. Remove that directory after retaining the artifacts.

The environment controls MOSETTA_CPU_MS and MOSETTA_STARTUP_CPU_MS are internal to each child. The host requires positive settings and checks both binary markers and SHA-256. A stock workerd executable cannot replace this build.

Before each upstream update, review LimitEnforcer, worker startup, workerLoader and V8 changes. Repeat native tests with MOSETTA_WORKERD_BINARY and MOSETTA_WORKERD_SHA256 set. Run Linux tests with a reaping init. Validate the package and applications on each intended architecture.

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
MOSETTA_WORKERD_SHA256 set. The host script supplies these to IsolatePool.
The package lives in /app/node_modules. Mount the script without masking this directory.
