#!/bin/sh
set -eu
cd "$(dirname "$0")"
exec docker compose exec -T clickhouse /bin/sh /opt/mosetta-clickhouse/maintenance.sh backup "$@"
