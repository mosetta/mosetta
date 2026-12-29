#!/usr/bin/env bash
# Keep Rust source locations in panic messages and file!() independent of
# the checkout and dependency cache. Only release builds use these flags.
set -euo pipefail
cd "$(dirname -- "${BASH_SOURCE[0]}")"
checkout=$(cd ../../.. && pwd -P)
cargo_home=${CARGO_HOME:-"$HOME/.cargo"}
if [[ $OSTYPE == msys* || $OSTYPE == cygwin* ]]; then
  checkout=$(cygpath -aw "$checkout")
  cargo_home=$(cygpath -aw "$cargo_home")
fi

# Match Cargo's flag precedence and support spaces in runner paths.
sep=$'\x1f'
flags=${CARGO_ENCODED_RUSTFLAGS-}
if [[ -z ${CARGO_ENCODED_RUSTFLAGS+x} && -n ${RUSTFLAGS:-} ]]; then
  read -r -a inherited <<< "$RUSTFLAGS"
  flags=$(IFS=$sep; echo "${inherited[*]}")
fi
flags="${flags:+$flags$sep}--remap-path-prefix=$checkout=/mosetta"
export CARGO_ENCODED_RUSTFLAGS="$flags$sep--remap-path-prefix=$cargo_home=/cargo"
exec cargo build --locked --release --bin mosetta-rt
