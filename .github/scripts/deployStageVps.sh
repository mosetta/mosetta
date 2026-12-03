#!/usr/bin/env bash
set -euo pipefail

role=${1:?expected primary or worker}
target=${VPS_HOST:?stage node or SSH alias is required}
if [[ -n ${VPS_USER:-} ]]; then target="$VPS_USER@$target"; fi
archive=${STAGE_BUILDER_ARCHIVE:?prepared builder archive is required}
revision=$(git rev-parse --verify HEAD)
ssh_opts=(-o BatchMode=yes)
if [[ -n ${VPS_SSH_IDENTITY_FILE:-} ]]; then ssh_opts+=(-i "$VPS_SSH_IDENTITY_FILE"); fi
if [[ -n ${VPS_SSH_HOST_KEY_POLICY:-} ]]; then ssh_opts+=(-o "StrictHostKeyChecking=$VPS_SSH_HOST_KEY_POLICY"); fi
printf -v rsync_ssh '%q ' ssh "${ssh_opts[@]}"

files=(deploy/vps/public-egress.mjs deploy/vps/docker-compose.stage-isolation.yml
  deploy/vps/docker-compose.stage-data.yml packages/vps/dist/stage-data/)
case "$role" in
  primary) files+=(deploy/vps/docker-compose.yml deploy/vps/docker-compose.cluster.yml deploy/vps/seed.mjs) ;;
  worker) files+=(deploy/vps/docker-compose.worker.yml) ;;
  *) exit 2 ;;
esac

# Build natively on each stage host. Only the pnpm deploy directory reaches its Docker daemon.
ssh "${ssh_opts[@]}" "$target" "docker build --label org.opencontainers.image.revision=$revision -t mosetta-stage-builder:stage -" < "$archive"
rsync -azR -e "$rsync_ssh" "${files[@]}" "$target:/opt/mosetta/"
# An existing edge mounts dist/main. Keep incoming code outside that directory until the
# registry, read-only identity and new broker have been checked on this node.
rsync -az --delete -e "$rsync_ssh" packages/vps/dist/main/ "$target:/opt/mosetta/packages/vps/dist/stage-incoming/"

ssh "${ssh_opts[@]}" "$target" bash -s -- "$role" "$revision" <<'REMOTE'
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
REMOTE
