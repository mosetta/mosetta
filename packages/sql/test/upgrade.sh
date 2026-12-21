#!/usr/bin/env bash
# Run from the package with a trusted, platform-native addon and Docker.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${MOSETTA_SQL_BINARY:?Set the absolute path to the native addon}"
: "${MOSETTA_SQL_SHA256:?Set the trusted SHA-256 of that addon}"

# The exact sqld distributed in the single-container VPS image.
image=ghcr.io/tursodatabase/libsql-server@sha256:6dd3eb276d9d3604e4a48ac4a999a2e267814732d57d7e94c04ba71482333a67
work=$(mktemp -d "${TMPDIR:-/tmp}/mosetta-sql-upgrade.XXXXXXXX")
container=''
cleanup() {
  if [[ -n $container ]]; then
    docker stop --timeout 40 "$container" >/dev/null || true
    docker rm --volumes "$container" >/dev/null || true
  fi
  find "$work" -depth -delete
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
work=$(cd "$work" && pwd -P)

# No host data or Docker socket is mounted. Each run gets a new container
# filesystem. Copy out the whole store only after a clean server shutdown.
old_server() {
  local phase=$1 destination=$2 input=${3:-}
  container=$(docker create --entrypoint /bin/sqld \
    --publish 127.0.0.1::8080 --publish 127.0.0.1::8081 "$image" \
    --db-path /tmp/sqld --enable-namespaces --snapshot-at-shutdown \
    --http-listen-addr 0.0.0.0:8080 --admin-listen-addr 0.0.0.0:8081)
  if [[ -n $input ]]; then docker cp "$input" "$container:/tmp/sqld"; fi
  docker start "$container" >/dev/null
  node test/upgrade/check.mjs "$phase" "$(docker port "$container" 8080/tcp)" "$(docker port "$container" 8081/tcp)"
  docker stop --timeout 40 "$container" >/dev/null
  [[ $(docker inspect --format '{{.State.ExitCode}}' "$container") == 0 ]] || {
    echo 'Original sqld did not stop cleanly' >&2
    return 1
  }
  docker cp "$container:/tmp/sqld" "$destination"
  docker rm --volumes "$container" >/dev/null
  container=''
}

old_server seed "$work/original"
cp -R "$work/original" "$work/upgraded"
node test/upgrade/check.mjs upgrade "$work/upgraded"
old_server rollback "$work/rolled-back" "$work/upgraded"
node test/upgrade/check.mjs reopen "$work/rolled-back"
echo 'sqld → addon → sqld → addon passed on disposable copies'
