# Building the embedded sqld addon

This experimental build links the real libSQL server into a Node-API module. It is
not a replacement for the deployed VPS database. A fatal replication-log error
can abort the whole Node process. Test in disposable child processes. Do not let
a second process open the same live database directory, including after a failed
shutdown until the first process has exited.

## Inputs and checks

From the package root, run `bash native/build.sh check`. Only Git and Bash are
needed. The script fetches [libSQL d6c75af6](https://github.com/tursodatabase/libsql/tree/d6c75af6353bb1c34985399608e37cd272a35aa1)
into a temporary repository, checks the exact commit, then applies
`native/patches/*.patch` in bytewise filename order. It checks the index and
whitespace after each patch. A separate index must reproduce the original tree
after reversing the series in reverse order. Release builds repeat these checks.

To reuse a local clone, set `LIBSQL_MIRROR` to its absolute path. The script only
fetches the pinned commit. It never uses local worktree edits or writes to the
mirror. Cargo still needs its locked dependency sources.

## Local build

Use Node 24 with matching headers, rustup with Rust 1.85.0, a native C compiler,
ar, CMake, Git and protoc. On macOS arm64 use the Xcode command line tools.
For Linux amd64 or arm64, see the Dockerfile for the Debian package list.
Set `NODE_INCLUDE_DIR` to the directory containing `node_api.h` for installations
without headers under the Node prefix. Run these commands from `packages/sql`.

```sh
rustup toolchain install 1.85.0 --profile minimal
export OUTPUT_DIR="$(mktemp -d)"
export CARGO_TARGET_DIR="$HOME/.cache/mosetta/sql-target"
JOBS=4 bash native/build.sh release
export MOSETTA_SQL_BINARY="$OUTPUT_DIR/sqld.node"
export MOSETTA_SQL_SHA256="$(cut -d' ' -f1 "$OUTPUT_DIR/sqld.node.sha256")"
node --test --test-concurrency=1 test/*.test.mjs
```

By default release outputs go to `./out`, and the Rust target directory is
temporary. Always use a trusted target cache. The build uses the addon's
`Cargo.lock` with `--locked` and the upstream Tokio compiler setting. Network tests use the OpenSSL command-line tool to issue short-lived certificates. The macOS
link step selects the vendored PCRE2 objects from Cargo's build messages for the
current build. The addon must load in Node before its SHA-256 manifest is written.

## Native Linux artifacts

On a Linux host or Docker Desktop with a builder for the target architecture:

```sh
export OUTPUT_DIR="$(mktemp -d)"
docker buildx build --target sql-native --output "type=local,dest=$OUTPUT_DIR" \
  -f native/Dockerfile .
```

The output is `amd64/` or `arm64/`, containing `sqld.node`, `sqld.node.sha256`
and `libsql-notices.txt`. On matching glibc Linux, set the two `MOSETTA_SQL_*`
variables above to the files in the architecture directory, run the Node tests,
then run `bash test/upgrade.sh` from the package root with access to Docker.
Do not load Linux binaries on macOS.

The `build-sql.yml` workflow runs on package changes or explicit invocation on native Linux runners.
An exact cache key covers the architecture, native inputs and workflow. Cached
artifacts also pass the patch, checksum, Node and upgrade checks. Download only
from a trusted run and compare the binary's SHA-256 with the digest in its job
summary. An adjacent checksum alone cannot establish provenance. Artifacts expire
after 14 days. The workflow does not publish packages or deploy a service.

The repository commit, Rust version, Cargo dependency graph and container base
images are pinned. The system packages and local toolchain environment may vary.
Do not assume byte-identical binaries between builds. Review each upstream change,
regenerate the lockfile deliberately if needed, recheck both patch directions,
and exercise replication, crash handling, restart and upgrade on isolated data
before trusting a new digest.

## Redistribution

Keep the copyright and permission notices from the upstream
[MIT license](https://github.com/tursodatabase/libsql/blob/d6c75af6353bb1c34985399608e37cd272a35aa1/LICENSE.md)
with copies and substantial portions of the software. Distribute the generated
`libsql-notices.txt` alongside the addon. It includes the upstream licenses for
sqld, libSQL SQLite, vendored Rust sources, SQLite3MultipleCiphers and PCRE2.
This file covers the checked-in upstream notices only. Before redistribution,
review the full dependency graph and bundled sources for each target, include
the applicable licenses, attribution, disclaimers and NOTICE files, and meet
any source availability or modification-notice requirements. The npm package's
own license does not replace third-party notices.
