#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
role=${1:?expected primary or worker}
revision=${2:?expected revision}
phase=${3:-deploy}
mode=${4:-0}
[[ $revision =~ ^[a-f0-9]{40}$ && $mode =~ ^[01]$ ]] || exit 2
exec 9>.stage-node-deploy.lock
flock -w 180 9
if [[ $role == primary ]]; then
  export STAGE_NETWORK=mosetta
  runtime_env=.env
  compose=(docker compose -p vps -f docker-compose.yml -f docker-compose.cluster.yml)
  if [[ -f docker-compose.override.yml ]]; then compose+=(-f docker-compose.override.yml); fi
elif [[ $role == worker ]]; then
  export STAGE_NETWORK=mosetta-worker
  runtime_env=.env.worker
  compose=(docker compose -p mosetta-worker --env-file "$runtime_env" -f docker-compose.worker.yml)
else
  exit 2
fi
compose+=(-f docker-compose.stage-isolation.yml --profile builder)

state=../../packages/vps/dist
opt_in=.stage-mutable-objects-sql
completed=.stage-mutable-objects-complete
if [[ -f $opt_in && $mode != 1 ]]; then
  echo 'SQL storage has been selected on this stage node. Deploy both nodes with SQL mode enabled.' >&2
  exit 1
fi
export S3_MUTABLE_OBJECTS_SQL=$mode

require_prepared() {
  [[ $(cat "$state/stage-incoming-revision" 2>/dev/null) == "$revision" ]] ||
    { echo 'The requested stage payload is not fully prepared' >&2; exit 1; }
}

require_removed() {
  local containers
  containers=$("${compose[@]}" ps --all -q edge-runtime)
  [[ -z $containers ]] ||
    { echo 'The previous edge container must be removed before SQL activation' >&2; exit 1; }
}

quiesce_edge() {
  require_prepared
  "${compose[@]}" stop --timeout 30 edge-runtime
  "${compose[@]}" rm -f edge-runtime
  require_removed
}

require_persisted() {
  # Resolve Compose without the deployment shell's override. A subsequent Compose recreation
  # must pick the same mode for every service participating in ingress and storage.
  env -u S3_MUTABLE_OBJECTS_SQL "${compose[@]}" config --format json | python3 -c '
import json, sys
services = json.load(sys.stdin)["services"]
required = ["edge-runtime", "caddy"] if sys.argv[1] == "primary" else ["edge-runtime"]
sys.exit(not all(services[name]["environment"].get("S3_MUTABLE_OBJECTS_SQL") == "1" for name in required))
' "$role"
}

persist_opt_in() (
  local env_file pending
  env_file=$(realpath "$runtime_env")
  [[ -f $env_file ]]
  if [[ $(tail -n1 "$env_file") != S3_MUTABLE_OBJECTS_SQL=1 ]]; then
    pending=$(mktemp "${env_file}.XXXXXX")
    trap 'rm -f -- "$pending"' EXIT
    cp -p -- "$env_file" "$pending"
    # Compose evaluates the last assignment. Retain all operator environment entries.
    printf '\nS3_MUTABLE_OBJECTS_SQL=1\n' >> "$pending"
    mv -f -- "$pending" "$env_file"
  fi
  require_persisted
)

caddy_ingress() (
  local active candidate backup=''
  active=$("${compose[@]}" config --format json | python3 -c '
import json, sys
mounts = json.load(sys.stdin)["services"]["caddy"]["volumes"]
source, = (m["source"] for m in mounts if m["target"] == "/etc/caddy/Caddyfile" and m["type"] == "bind")
print(source)
')
  candidate=$(mktemp "${active}.XXXXXX")
  trap 'rm -f -- "$candidate"; if [[ -n $backup ]]; then rm -f -- "$backup"; fi' EXIT
  python3 ./stage-caddy-ingress.py "$active" ./Caddyfile.stage-reference > "$candidate"
  if [[ $1 == current ]]; then
    cmp -s "$active" "$candidate"
    [[ $("${compose[@]}" exec -T caddy printenv S3_MUTABLE_OBJECTS_SQL) == 1 ]]
    python3 - "$candidate" "${compose[@]}" <<'CHECK'
import json, subprocess, sys

def edge_upstreams(config):
    if isinstance(config, dict):
        health_uri = config.get("health_checks", {}).get("active", {}).get("uri")
        if config.get("handler") == "reverse_proxy" and health_uri == "/__mosetta_vps_health__":
            yield {upstream["dial"] for upstream in config["upstreams"]}
        for value in config.values():
            yield from edge_upstreams(value)
    elif isinstance(config, list):
        for value in config:
            yield from edge_upstreams(value)

with open(sys.argv[1], "rb") as candidate:
    exec_caddy = [*sys.argv[2:], "exec", "-T", "caddy"]
    expected = subprocess.check_output(
        [*exec_caddy, "caddy", "adapt", "--config", "-", "--adapter", "caddyfile"],
        stdin=candidate, stderr=subprocess.DEVNULL,
    )
    live = json.loads(subprocess.check_output([*exec_caddy, "wget", "-qO-", "http://127.0.0.1:2019/config/"]))
if json.loads(expected) != live:
    sys.exit("Active primary ingress differs from its validated Caddyfile")
groups = list(edge_upstreams(live))
if not groups or len(groups[0]) != 2 or any(group != groups[0] for group in groups):
    sys.exit("Active primary ingress does not address both stage edges")
nodes = set()
for address in groups[0]:
    reply = json.loads(subprocess.check_output(
        [*exec_caddy, "wget", "-T", "8", "-qO-", f"http://{address}/__mosetta_vps_health__"],
    ))
    if reply.get("ok") is not True or reply.get("codeStoreRevision") != 2 or not reply.get("nodeId"):
        sys.exit(f"Caddy upstream {address} is not ready in SQL mode")
    nodes.add(reply["nodeId"])
sys.exit(len(nodes) != 2)
CHECK
    return
  fi
  # Validate against the same environment and imports even if a previous attempt left Caddy down.
  "${compose[@]}" run --rm --no-deps -T --entrypoint caddy caddy validate --config - --adapter caddyfile < "$candidate"
  [[ $1 == install ]] || return 0
  if ! cmp -s "$active" "$candidate"; then
    if [[ ! -e $active.pre-sql ]]; then
      backup=$(mktemp "${active}.pre-sql.XXXXXX")
      cp -p -- "$active" "$backup"
      mv -f -- "$backup" "$active.pre-sql"
    fi
    chmod --reference="$active" "$candidate"
    chown --reference="$active" "$candidate"
    mv -f -- "$candidate" "$active"
  fi
  # Recreating remounts the renamed file and refreshes the opt-in environment.
  "${compose[@]}" up -d --no-deps --force-recreate --no-build --wait --wait-timeout 120 caddy
)

prepare() {
  rm -f "$state/stage-incoming-revision"
  "${compose[@]}" config --quiet
  "${compose[@]}" -f docker-compose.stage-data.yml run --rm --no-deps -T stage-data-prepare "$role"
  if [[ $role == primary && $mode == 1 ]]; then caddy_ingress validate; fi
  printf '%s\n' "$revision" > "$state/stage-incoming-revision"
}

sql_ready() {
  local address
  address=$("${compose[@]}" port edge-runtime 9000)
  curl --silent --show-error --fail --max-time 5 --retry 3 --retry-delay 1 --retry-max-time 15 \
    "http://$address/__mosetta_vps_health__" | python3 -c '
import json, sys
health = json.load(sys.stdin)
sys.exit(not (health.get("ok") is True and health.get("codeStoreRevision") == 2))
'
}

start_services() {
  require_prepared
  "${compose[@]}" up -d --no-deps --force-recreate --no-build --wait --wait-timeout 120 builder public-egress
  local builder_id running_revision
  builder_id=$("${compose[@]}" ps -q builder)
  running_revision=$(docker inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$builder_id")
  [[ $running_revision == "$revision" ]] || { echo 'Running builder revision differs from stage checkout' >&2; exit 1; }
  rsync -a --delete --delay-updates "$state/stage-incoming/" "$state/main/"
  "${compose[@]}" up -d --no-deps --force-recreate --no-build --wait --wait-timeout 120 edge-runtime
  timeout 15s "${compose[@]}" exec -T edge-runtime bash -se <<'PROBE'
[[ $BUILDER_URL == http://mosetta-build-broker:8080 ]]
exec 3<>/dev/tcp/mosetta-build-broker/8080
printf 'GET /ping HTTP/1.1\r\nHost: mosetta-build-broker\r\nConnection: close\r\n\r\n' >&3
IFS= read -r status <&3
[[ $status == *' 204 '* ]]
version=''
while IFS= read -r line <&3 && [[ $line != $'\r' ]]; do
  if [[ ${line,,} == x-mosetta-builder:* ]]; then version=${line#*: }; fi
done
[[ ${version%$'\r'} == "$BUILDER_VERSION" ]]
exec 4<>"/dev/tcp/public-egress/${EDGE_EGRESS_PORT:-9001}"
printf 'GET / HTTP/1.1\r\nHost: public-egress\r\nConnection: close\r\n\r\n' >&4
IFS= read -r status <&4
[[ $status == *' 404 '* ]]
PROBE
  if [[ $mode == 1 ]]; then sql_ready; fi

  # The worker previously used a different Compose project's builder. Retire that exact instance
  # only after its local edge has reached the new broker on the dedicated alias.
  if [[ $role == worker ]]; then
    local legacy
    legacy=$(docker ps -aq --no-trunc --filter 'name=^/vps-builder-1$' --filter 'label=com.docker.compose.project=vps' --filter 'label=com.docker.compose.service=builder')
    if [[ -n $legacy ]]; then
      docker stop --time 30 "$legacy"
      docker rm "$legacy"
    fi
  fi
}

probe_indexes() (
  local address origin authority headers body status etag key
  address=$("${compose[@]}" port edge-runtime 9000)
  origin=$("${compose[@]}" exec -T edge-runtime printenv CODE_PUBLIC_ORIGIN)
  authority=${origin#*://}
  authority=${authority%/}
  headers=$(mktemp)
  body=$(mktemp)
  trap 'rm -f -- "$headers" "$body"' EXIT

  for key in index.json deps/index.json; do
    status=$(curl --silent --show-error --max-time 10 --output "$body" --dump-header "$headers" \
      --write-out '%{http_code}' --header "Host: $authority" "http://$address/projects/platform/$key")
    etag=$(awk 'tolower($1)=="etag:" {sub(/\r$/, "", $2); print $2}' "$headers")
    [[ $status == 200 && -n $etag ]]
    status=$(curl --silent --show-error --max-time 10 --output /dev/null --write-out '%{http_code}' \
      --header "Host: $authority" --header "If-None-Match: $etag" "http://$address/projects/platform/$key")
    [[ $status == 304 ]]
    printf '%s %s %s\n' "$key" "$etag" "$(sha256sum < "$body" | cut -d' ' -f1)"
  done
)

case "$phase:$mode" in
  deploy:0) prepare; start_services ;;
  prepare:1) prepare ;;
  rolling-ready:1)
    require_prepared
    [[ -f $opt_in && -f $completed ]]
    require_persisted
    sql_ready
    if [[ $role == primary ]]; then caddy_ingress current; fi
    ;;
  deploy:1)
    [[ -f $opt_in && -f $completed ]]
    require_persisted
    if [[ $role == primary ]]; then caddy_ingress current; fi
    quiesce_edge
    start_services
    ;;
  quiesce:1) quiesce_edge ;;
  arm:1)
    require_prepared
    require_removed
    # Keep the one-way shutdown barrier across partial deploys and service restarts.
    touch "$opt_in"
    rm -f "$completed"
    persist_opt_in
    ;;
  ingress:1)
    require_prepared
    require_removed
    [[ $role == primary && -f $opt_in ]]
    require_persisted
    caddy_ingress install
    ;;
  activate:1)
    require_removed
    [[ -f $opt_in ]]
    require_persisted
    start_services
    ;;
  probe-indexes:1) sql_ready; probe_indexes ;;
  publish-api:1)
    require_prepared
    [[ $role == primary ]]
    sql_ready
    "${compose[@]}" -f docker-compose.stage-data.yml run --rm --no-deps -T stage-api-publish
    ;;
  complete:1)
    [[ -f $opt_in ]]
    require_persisted
    sql_ready
    if [[ $role == primary ]]; then caddy_ingress current; fi
    touch "$completed"
    ;;
  *) exit 2 ;;
esac
