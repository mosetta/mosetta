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

files=(deploy/vps/public-egress.mjs deploy/vps/apply-stage-node.sh deploy/vps/docker-compose.stage-isolation.yml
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

# Keep the deployment program separate from the stdin used by SSH and Compose.
ssh "${ssh_opts[@]}" "$target" bash /opt/mosetta/deploy/vps/apply-stage-node.sh "$role" "$revision" </dev/null
