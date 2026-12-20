#!/usr/bin/env bash
# Preserve the existing VPS builder entry point.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd -P)
exec bash "$here/../../../packages/isolate/native/build.sh" "$@"
