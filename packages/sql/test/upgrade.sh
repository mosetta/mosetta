#!/usr/bin/env bash
# Run from the package with a trusted, platform-native addon and Docker.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${MOSETTA_SQL_BINARY:?Set the absolute path to the native addon}"
: "${MOSETTA_SQL_SHA256:?Set the trusted SHA-256 of that addon}"

# The exact sqld distributed in the single-container VPS image.
current=ghcr.io/tursodatabase/libsql-server@sha256:6dd3eb276d9d3604e4a48ac4a999a2e267814732d57d7e94c04ba71482333a67
# Previous upstream release, independently pinned for an engine-version transition.
previous=ghcr.io/tursodatabase/libsql-server@sha256:dedf5273da945d90f3b85fe367ed8f821349117ac2c488bf43c4a6bf9f2123e0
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

round_trip() {
  local image=$1 revision=$2 root="$work/$2" version
  mkdir "$root"
  version=$(docker run --rm --network none --entrypoint /bin/sqld "$image" --version)
  echo "$version"
  [[ "$version" == *"$revision"* ]] || { echo "Unexpected upstream revision" >&2; return 1; }
  old_server seed "$root/original"
  cp -R "$root/original" "$root/upgraded"
  node test/upgrade/check.mjs upgrade "$root/upgraded"
  old_server rollback "$root/rolled-back" "$root/upgraded"
  node test/upgrade/check.mjs reopen "$root/rolled-back"
  echo "sqld $revision → addon → sqld $revision → addon passed on disposable copies"
}

round_trip "$current" d6c75af6
round_trip "$previous" 40c272de
