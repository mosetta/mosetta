#!/usr/bin/env bash
set -euo pipefail

role=${1:?expected primary or worker}
mode=${STAGE_MUTABLE_OBJECTS_SQL:-0}
[[ $mode =~ ^[01]$ ]] || exit 2
archive=${STAGE_BUILDER_ARCHIVE:?prepared builder archive is required}
revision=$(git rev-parse --verify HEAD)
ssh_opts=(-o BatchMode=yes)
if [[ -n ${VPS_SSH_IDENTITY_FILE:-} ]]; then ssh_opts+=(-i "$VPS_SSH_IDENTITY_FILE"); fi
if [[ -n ${VPS_SSH_HOST_KEY_POLICY:-} ]]; then ssh_opts+=(-o "StrictHostKeyChecking=$VPS_SSH_HOST_KEY_POLICY"); fi
printf -v rsync_ssh '%q ' ssh "${ssh_opts[@]}"

ssh_target() {
  if [[ -n ${VPS_USER:-} ]]; then printf '%s@%s' "$VPS_USER" "$1"; else printf '%s' "$1"; fi
}

upload() {
  local node=$1 target=$2
  local files=(deploy/vps/public-egress.mjs deploy/vps/apply-stage-node.sh deploy/vps/docker-compose.stage-isolation.yml
    deploy/vps/docker-compose.stage-data.yml packages/vps/dist/stage-data/)
  case "$node" in
    primary) files+=(deploy/vps/docker-compose.yml deploy/vps/docker-compose.cluster.yml deploy/vps/seed.mjs
      deploy/vps/seed-mutable-objects.mjs packages/vps/src/mutableObjectKeys.mjs packages/sqlite-http/src/mutableObjects.mjs) ;;
    worker) files+=(deploy/vps/docker-compose.worker.yml) ;;
    *) exit 2 ;;
  esac

  # Invalidate the previous preparation receipt before replacing any payload.
  ssh "${ssh_opts[@]}" "$target" "rm -f /opt/mosetta/packages/vps/dist/stage-incoming-revision"
  # Build natively on each stage host. Only the pnpm deploy directory reaches its Docker daemon.
  ssh "${ssh_opts[@]}" "$target" "docker build --label org.opencontainers.image.revision=$revision -t mosetta-stage-builder:stage -" < "$archive"
  rsync -azR -e "$rsync_ssh" "${files[@]}" "$target:/opt/mosetta/"
  if [[ $node == primary ]]; then
    rsync -az -e "$rsync_ssh" packages/vps/dist/stage-data/seed-release.mjs "$target:/opt/mosetta/deploy/vps/"
    if [[ $mode == 1 ]]; then
      rsync -az --delete -e "$rsync_ssh" packages/vps/dist/stage-api/ "$target:/opt/mosetta/packages/vps/dist/stage-api/"
    fi
  fi
  # The active stage Caddyfile is chosen by a host-local Compose override.
  if [[ $node == primary && $mode == 1 ]]; then
    rsync -az -e "$rsync_ssh" deploy/vps/Caddyfile "$target:/opt/mosetta/deploy/vps/Caddyfile.stage-reference"
    rsync -az -e "$rsync_ssh" deploy/vps/stage-caddy-ingress.py "$target:/opt/mosetta/deploy/vps/"
  fi
  # The active edge mounts dist/main. Leave it intact until this node has passed preparation.
  rsync -az --delete -e "$rsync_ssh" packages/vps/dist/main/ "$target:/opt/mosetta/packages/vps/dist/stage-incoming/"
}

apply() {
  local node=$1 target=$2 phase=$3
  # Keep stdin separate from the deployment program so Compose gets the intended probe input.
  ssh "${ssh_opts[@]}" "$target" bash /opt/mosetta/deploy/vps/apply-stage-node.sh "$node" "$revision" "$phase" "$mode" </dev/null
}

if [[ $role == cluster ]]; then
  primary=$(ssh_target "${VPS_PRIMARY:?primary stage node is required}")
  worker=$(ssh_target "${VPS_WORKER:?worker stage node is required}")
  [[ $primary != "$worker" ]] || { echo 'Stage nodes must be distinct' >&2; exit 2; }
  upload primary "$primary"
  upload worker "$worker"
  if [[ $mode == 0 ]]; then
    apply primary "$primary" deploy
    apply worker "$worker" deploy
    exit
  fi

  apply primary "$primary" prepare
  apply worker "$worker" prepare
  if apply primary "$primary" rolling-ready && apply worker "$worker" rolling-ready; then
    # Primary must be healthy again before the worker is touched. Keep Caddy in service.
    apply primary "$primary" deploy
    apply worker "$worker" deploy
  else
    apply primary "$primary" quiesce
    apply worker "$worker" quiesce

    # No old writers remain. Keep both nodes in SQL mode even if this process stops halfway.
    apply primary "$primary" arm
    apply worker "$worker" arm
    apply primary "$primary" ingress
    apply primary "$primary" activate
    apply worker "$worker" activate
  fi
  primary_indexes=$(apply primary "$primary" probe-indexes)
  worker_indexes=$(apply worker "$worker" probe-indexes)
  if [[ $primary_indexes != "$worker_indexes" ]]; then
    echo 'Stage nodes disagree on the published platform indexes. Retry the cluster deployment with SQL mode enabled.' >&2
    exit 1
  fi
  # Update the publication API through the new host contract, including when its old tile cannot publish itself.
  apply primary "$primary" publish-api
  apply primary "$primary" complete
  apply worker "$worker" complete
  printf '%s\n' "$primary_indexes"
else
  [[ $mode == 0 ]] || { echo 'Use cluster to roll out SQL mode on both stage nodes' >&2; exit 2; }
  target=$(ssh_target "${VPS_HOST:?stage node or SSH alias is required}")
  upload "$role" "$target"
  apply "$role" "$target" deploy
fi
