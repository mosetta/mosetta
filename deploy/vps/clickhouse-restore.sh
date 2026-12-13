#!/bin/sh
set -eu
usage() {
  printf '%s\n' 'Usage: clickhouse-restore.sh BACKUP_ID' >&2
  exit 1
}
[ "$#" -eq 1 ] || usage
case "$1" in
  *[!A-Za-z0-9_-]*|[-_]*) usage ;;
esac
[ "${#1}" -gt 0 ] && [ "${#1}" -le 128 ] || usage

cd "$(dirname "$0")"
ingest=$(docker compose ps --status running -q telemetry-ingest)
if [ -n "$ingest" ]; then
  printf '%s\n' 'Stop telemetry-ingest before running a restore.' >&2
  exit 1
fi
docker compose up -d --wait --wait-timeout 90 --no-deps clickhouse
exec docker compose exec -T clickhouse /bin/sh /opt/mosetta-clickhouse/maintenance.sh restore "$1"
