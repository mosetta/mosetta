#!/usr/bin/env bash
set -euo pipefail
cd /opt/mosetta/deploy/vps
if [[ $1 == primary ]]; then
  export STAGE_NETWORK=mosetta
  compose=(docker compose -p vps -f docker-compose.yml -f docker-compose.cluster.yml)
  if [[ -f docker-compose.override.yml ]]; then compose+=(-f docker-compose.override.yml); fi
else
  export STAGE_NETWORK=mosetta-worker
  compose=(docker compose -p mosetta-worker --env-file .env.worker -f docker-compose.worker.yml)
fi
compose+=(-f docker-compose.stage-isolation.yml --profile builder)
"${compose[@]}" config --quiet
"${compose[@]}" -f docker-compose.stage-data.yml run --rm --no-deps -T stage-data-prepare "$1"
"${compose[@]}" up -d --no-deps --force-recreate --no-build --wait --wait-timeout 120 builder public-egress
builder_id=$("${compose[@]}" ps -q builder)
revision=$(docker inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$builder_id")
[[ $revision == "$2" ]] || { echo 'Running builder revision differs from stage checkout' >&2; exit 1; }
rsync -a --delete --delay-updates ../../packages/vps/dist/stage-incoming/ ../../packages/vps/dist/main/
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

# The worker previously used a different Compose project's builder. Retire that exact instance
# only after its local edge has reached the new broker on the dedicated alias.
if [[ $1 == worker ]]; then
  legacy=$(docker ps -aq --no-trunc --filter 'name=^/vps-builder-1$' --filter 'label=com.docker.compose.project=vps' --filter 'label=com.docker.compose.service=builder')
  if [[ -n $legacy ]]; then
    docker stop --time 30 "$legacy"
    docker rm "$legacy"
  fi
fi
