#!/usr/bin/env bash
# Build the isolate executor in an isolated checkout. Nothing is published or deployed.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd -P)
tag=v1.20261217.1
revision=12d79f4236ce9115700f348e7fb9dbd31246c6fc
mode=${1:-fastbuild}
case "$mode" in check|fastbuild|release) ;; *) echo "Use check, fastbuild or release" >&2; exit 64 ;; esac
case "$(uname -s)/$(uname -m)" in
  Linux/aarch64|Linux/arm64) platform=linux-arm64 ;;
  Linux/x86_64) platform=linux-x86_64 ;;
  Darwin/arm64) platform=darwin-arm64 ;;
  *) echo "Unsupported builder" >&2; exit 1 ;;
esac
if [ -n "${OUTPUT_DIR:-}" ]; then
  mkdir -p "$OUTPUT_DIR"
  OUTPUT_DIR=$(cd "$OUTPUT_DIR" && pwd -P)
fi
build=$(mktemp -d "${TMPDIR:-/tmp}/mosetta-workerd.XXXXXXXX")
echo "Build directory: $build"
cd "$build"
git -c advice.detachedHead=false clone --quiet --depth=1 --branch "$tag" https://github.com/cloudflare/workerd.git source
cd source
test "$(git rev-parse HEAD)" = "$revision"
git apply --check "$here/cpu.patch"
git apply --index "$here/cpu.patch"
git diff --cached --check
git apply -R --check "$here/cpu.patch"
if [ "$mode" = check ]; then exit 0; fi
if [[ "$platform" = linux-* ]]; then
  cc -O2 -Wall -Wextra -Werror -static "$here/guard.c" -o ../workerd.guard
fi

version=$(cat .bazelversion)
name=bazel-$version-$platform
url=https://releases.bazel.build/$version/release/$name
curl -fsSL --retry 3 "$url" -o "../$name"
curl -fsSL --retry 3 "$url.sha256" -o ../bazel.sha256
verify() {
  if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}
(cd ..; verify -c bazel.sha256)
chmod +x "../$name"
flags=(--config=no-perfetto --strip=always)
if [ "$mode" = release ]; then
  case "$platform" in
    darwin-*) flags+=(--config=release_macos) ;;
    linux-*) flags+=(--config=release_linux-without-pgo) ;;
  esac
else
  flags+=(--copt=-g0 --host_copt=-g0 --host_per_file_copt='external/.*@-O0,-g0')
  case "$platform" in
    darwin-*) flags+=(--per_file_copt='external/.*@-O0,-g0') ;;
    linux-*) flags+=(--copt=-O1 --per_file_copt='external/.*@-O1,-g0') ;;
  esac
fi
"../$name" --batch --output_user_root="$build/cache" --host_jvm_args=-Xmx2500m --nosystem_rc --nohome_rc \
  build //src/workerd/server:workerd --jobs="${JOBS:-4}" "${flags[@]}"
cp bazel-bin/src/workerd/server/workerd ../workerd
cd ..
./workerd --version
digest=$(verify workerd | awk '{print $1}')
MOSETTA_WORKERD_BINARY="$PWD/workerd" MOSETTA_WORKERD_SHA256="$digest" \
  node "$here/smoke.mjs"
verify workerd > workerd.sha256
if [ -n "${OUTPUT_DIR:-}" ]; then
  cp workerd workerd.sha256 "$OUTPUT_DIR/"
  if [[ "$platform" = linux-* ]]; then cp workerd.guard "$OUTPUT_DIR/"; fi
fi
echo "Verified executable: ${OUTPUT_DIR:-$PWD}/workerd"
