#!/usr/bin/env bash
# Build outside the checkout. Never reuse a patched libSQL worktree.
set -euo pipefail
export LC_ALL=C
here=$(cd "$(dirname "$0")" && pwd -P)
revision=d6c75af6353bb1c34985399608e37cd272a35aa1
remote=https://github.com/tursodatabase/libsql.git
toolchain=1.85.0
mode=${1:-check}
fail() { echo "$*" >&2; exit 1; }
case "$mode" in check|release) ;; *) fail "Use check or release" ;; esac
if [[ -n ${LIBSQL_MIRROR:-} ]]; then
  remote=$(cd "$LIBSQL_MIRROR" && pwd -P)
fi
patches=("$here"/patches/*.patch)
[[ -f ${patches[0]} ]] || fail "No libSQL patches found"
work=$(mktemp -d "${TMPDIR:-/tmp}/mosetta-sql.XXXXXXXX")
work=$(cd "$work" && pwd -P)
trap 'rm -rf -- "$work"' EXIT
source_dir="$work/upstream"
git init -q "$source_dir"
upstream() { git -C "$source_dir" "$@"; }
upstream fetch --quiet --no-tags --depth=1 "$remote" "$revision"
upstream checkout --quiet --detach FETCH_HEAD
[[ $(upstream rev-parse HEAD) == "$revision" ]] || fail "Unexpected libSQL revision"
[[ -z $(upstream status --porcelain) ]] || fail "Dirty upstream checkout"
for patch in "${patches[@]}"; do
  echo "Checking ${patch##*/}"
  upstream apply --check --index "$patch"
  upstream apply --index "$patch"
  upstream diff --cached --check
done
upstream diff --exit-code
tree=$(upstream write-tree)
[[ "$tree" != "$(upstream rev-parse HEAD^{tree})" ]] || fail "Patch series has no effect"
# Reverse a separate copy of the exact staged tree. Later patches may edit earlier hunks.
(
  export GIT_INDEX_FILE="$work/reverse.index"
  upstream read-tree "$tree"
  for ((i=${#patches[@]}-1;i>=0;i--)); do
    upstream apply --cached --reverse --check "${patches[i]}"
    upstream apply --cached --reverse "${patches[i]}"
  done
  upstream diff --cached --exit-code HEAD
)
echo "libSQL $revision, patched tree $tree"
if [[ "$mode" == check ]]; then exit 0; fi

case "$(uname -s)/$(uname -m)" in
  Linux/aarch64|Linux/arm64|Linux/x86_64) platform=linux ;;
  Darwin/arm64) platform=darwin ;;
  *) fail "Build on Linux x86_64/arm64 or macOS arm64" ;;
esac
out=${OUTPUT_DIR:-"$PWD/out"}
mkdir -p "$out" "${CARGO_TARGET_DIR:=$work/target}"
out=$(cd "$out" && pwd -P)
CARGO_TARGET_DIR=$(cd "$CARGO_TARGET_DIR" && pwd -P)
export CARGO_TARGET_DIR
export CARGO_BUILD_JOBS=${JOBS:-${CARGO_BUILD_JOBS:-4}}
export CARGO_NET_GIT_FETCH_WITH_CLI=true RUSTFLAGS='--cfg tokio_unstable'
export SOURCE_DATE_EPOCH=$(upstream show -s --format=%ct HEAD)
export VERGEN_GIT_SHA="$revision"
node_include=${NODE_INCLUDE_DIR:-$(node -p "require('node:path').resolve(process.execPath, '../../include/node')")}
[[ -r "$node_include/node_api.h" ]] || fail "Set NODE_INCLUDE_DIR to the Node header directory"
mkdir "$work/addon"
cp -R "$here"/addon/{Cargo.toml,Cargo.lock,src,shim.c,query.h} "$work/addon/"
cd "$work/addon"
cc -fPIC -O2 -I"$node_include" -c shim.c -o "$work/shim.o"
link=("-Clink-arg=$work/shim.o")
suffix=so
if [[ "$platform" == darwin ]]; then
  # Apple's linker needs these additional archive members from this exact libsql-ffi build.
  cargo "+$toolchain" build -p libsql-server --lib --locked --release \
    --message-format=json-render-diagnostics > "$work/server.jsonl"
  ffi=$(node -e '
    const dirs = require("node:fs").readFileSync(process.argv[1],"utf8").trim().split("\n")
      .map(line => JSON.parse(line))
      .filter(it => it.reason === "build-script-executed" && /\/libsql-ffi-[^/]+\/out$/.test(it.out_dir));
    if (dirs.length !== 1) throw Error("Cannot identify the libsql-ffi build directory");
    console.log(dirs[0].out_dir);
  ' "$work/server.jsonl")
  ar rcs "$work/extra.a" "$ffi"/*-pcre2_{auto_possess,chartables,compile,config,context}.o
  link=("-Clink-arg=$work/extra.a" "${link[@]}" -Clink-arg=-Wl,-undefined,dynamic_lookup)
  suffix=dylib
fi
cargo "+$toolchain" rustc --lib --release --locked -- "${link[@]}"
cp "$CARGO_TARGET_DIR/release/libmosetta_sqld_lab.$suffix" "$work/sqld.node"
cd "$work"
node -e 'require("./sqld.node")'
digest() {
  if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}
digest sqld.node > sqld.node.sha256
# Retain the upstream copyright and license texts with every binary.
{
  echo "libSQL $revision, patched tree $tree"
  for notice in LICENSE.md libsql-sqlite3/LICENSE.md vendored/{rusqlite,sqlite3-parser}/LICENSE \
    libsql-ffi/bundled/{SQLite3MultipleCiphers,sqlean/regexp/pcre2}/LICENSE; do
    printf '\n--- %s ---\n\n' "$notice"
    cat "$source_dir/$notice"
  done
} > libsql-notices.txt
cp sqld.node sqld.node.sha256 libsql-notices.txt "$out/"
(cd "$out" && digest -c sqld.node.sha256)
echo "Verified addon: $out/sqld.node"
