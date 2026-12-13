#!/bin/sh
# Starts an isolated Docker project. Only test-created containers and volumes are removed.
set -eu
cd "$(dirname "$0")"
vps_dir=$(pwd)
workspace=$(mktemp -d)
export COMPOSE_PROJECT_NAME="mosetta-pm0059-$$-$(od -An -tx1 -N4 /dev/urandom | tr -d ' \n')"
export COMPOSE_FILE=docker-compose.yml:docker-compose.clickhouse-s3.yml:clickhouse/test/compose.yml
export COMPOSE_DISABLE_ENV_FILE=1
export COMPOSE_PROFILES=telemetry
cleanup() {
  status=$?
  trap - EXIT
  if [ "$status" -ne 0 ]; then docker compose logs --tail 60 garage clickhouse >&2 || true; fi
  docker compose down -v >&2 || status=1
  rm -r "$workspace"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

export PLATFORM_DOMAIN=pm0059.invalid PROJECTS_DOMAIN=pm0059.invalid
export COOKIE_SIGNING_KEY=test IDENTITY_INTERNAL_SECRET=test IDENTITY_SIGNING_KEYS=test PLATFORM_INTERNAL_SECRET=test
export PREVIEW_SIGNING_KEY=test SECRETS_KEY=test
export GARAGE_RPC_SECRET="$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')" GARAGE_ADMIN_TOKEN=test
export CLICKHOUSE_IMAGE=clickhouse/clickhouse-server:26.11.18.10-alpine
export CLICKHOUSE_USER=mosetta CLICKHOUSE_PASSWORD=pm0059-test-password CLICKHOUSE_DATABASE=mosetta_telemetry
export CLICKHOUSE_BACKUP_S3_ACCESS_KEY_ID=GK111111111111111111111111
export CLICKHOUSE_BACKUP_S3_SECRET_ACCESS_KEY=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
export CLICKHOUSE_BACKUP_S3_REGION=auto
export CLICKHOUSE_BACKUP_S3_URL=http://garage:3900/telemetry-backups/source
export CLICKHOUSE_CACHE_MAX_SIZE=128Mi
export CLICKHOUSE_S3_ENDPOINT= CLICKHOUSE_S3_BUCKET= CLICKHOUSE_S3_PREFIX= CLICKHOUSE_S3_REGION=
export CLICKHOUSE_S3_ACCESS_KEY_ID= CLICKHOUSE_S3_SECRET_ACCESS_KEY=
export TEST_NOW="$(node -p 'Math.floor(Date.now() / 60000) * 60000')"

(cd ../.. && node -e '
  require("./packages/integration-tests/node_modules/esbuild").buildSync({
    entryPoints: ["deploy/vps/clickhouse/test/mql.mjs"], bundle: true, platform: "node",
    format: "esm", outfile: process.argv[1]
  })
' "$workspace/mql.mjs")

garage() { docker compose exec -T garage /garage "$@"; }
sql() {
  docker compose exec -T clickhouse clickhouse-client --config-file /opt/mosetta-clickhouse/client.xml \
    --database "$CLICKHOUSE_DATABASE" --query "$1"
}
fixture() {
  TEST_CLICKHOUSE_URL="http://$(docker compose port clickhouse 8123)" node "$workspace/mql.mjs" "$@"
}
clean_clickhouse() {
  docker compose rm --stop --force clickhouse
  docker volume rm "${COMPOSE_PROJECT_NAME}_clickhouse_data"
}
assert_storage() {
  policy=$1 disk=$2
  [ "$(sql "SELECT uniqExact(table) FROM system.parts WHERE database = currentDatabase() AND active AND disk_name = '$disk'")" = 3 ]
  [ "$(sql "SELECT count() FROM system.tables WHERE database = currentDatabase() AND storage_policy = '$policy'")" = 3 ]
}
start_clickhouse() { docker compose up -d --wait --wait-timeout 60 --no-deps clickhouse; }
seed() {
  fixture seed
  old_partition=$(node -p 'new Date(Number(process.env.TEST_NOW) - 179 * 86400000).toISOString().slice(0, 10).replaceAll("-", "")')
  sql "ALTER TABLE telemetry_events DROP PARTITION $old_partition"
  [ "$(sql "SELECT count() FROM telemetry_events WHERE name='old-event'")" = 0 ]
}

docker compose up -d garage
node_id=
for attempt in $(seq 1 30); do
  node_id=$(garage status 2>/dev/null | awk '$1 ~ /^[0-9a-f]+$/ && length($1) >= 16 {print $1; exit}')
  [ -z "$node_id" ] || break
  sleep 1
done
[ -n "$node_id" ]
garage layout assign -z test -c 1G "$node_id"
garage layout apply --version 1
garage bucket create telemetry-data
garage bucket create telemetry-backups
garage bucket create telemetry-destination
garage key import --yes -n backups "$CLICKHOUSE_BACKUP_S3_ACCESS_KEY_ID" "$CLICKHOUSE_BACKUP_S3_SECRET_ACCESS_KEY"
garage bucket allow --read --write telemetry-backups --key backups
garage key import --yes -n restore GK444444444444444444444444 dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd
garage bucket allow --read telemetry-backups --key restore
garage key import --yes -n data GK222222222222222222222222 bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
garage bucket allow --read --write telemetry-data --key data
garage key import --yes -n destination GK333333333333333333333333 cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc
garage bucket allow --read --write telemetry-destination --key destination

start_clickhouse
seed
assert_storage default default
local_backup=$("$vps_dir/clickhouse-backup.sh")
fixture snapshot > "$workspace/local.json"

export CLICKHOUSE_S3_ENDPOINT=http://garage:3900 CLICKHOUSE_S3_BUCKET=telemetry-data CLICKHOUSE_S3_PREFIX=converted
export CLICKHOUSE_S3_REGION=auto CLICKHOUSE_S3_ACCESS_KEY_ID=GK222222222222222222222222
export CLICKHOUSE_S3_SECRET_ACCESS_KEY=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
if docker compose up -d --wait --wait-timeout 8 --no-deps clickhouse; then
  printf '%s\n' 'ClickHouse unexpectedly accepted an in-place switch to S3.' >&2
  exit 1
fi
docker compose logs --no-color clickhouse | grep -q 'initialized with local storage'
clean_clickhouse
"$vps_dir/clickhouse-restore.sh" "$local_backup"
assert_storage mosetta_s3 mosetta_s3_cache
fixture snapshot > "$workspace/converted.json"
cmp "$workspace/local.json" "$workspace/converted.json"

clean_clickhouse
export CLICKHOUSE_S3_PREFIX=source
start_clickhouse
seed
assert_storage mosetta_s3 mosetta_s3_cache
full_backup=$("$vps_dir/clickhouse-backup.sh" --full)
fixture append
incremental_backup=$("$vps_dir/clickhouse-backup.sh")
[ "$full_backup" != "$incremental_backup" ]
[ "$(sql "SELECT count() FROM system.backups WHERE status = 'BACKUP_CREATED' AND position(name, '$incremental_backup') > 0 AND position(base_backup_name, '$full_backup') > 0")" = 1 ]
fixture snapshot second-event > "$workspace/before.json"
[ "$(sql 'SELECT max_size FROM system.filesystem_cache_settings')" = 134217728 ]
[ "$(sql 'SELECT current_size BETWEEN 1 AND max_size FROM system.filesystem_cache_settings')" = 1 ]

clean_clickhouse
export CLICKHOUSE_BACKUP_S3_ACCESS_KEY_ID=GK444444444444444444444444
export CLICKHOUSE_BACKUP_S3_SECRET_ACCESS_KEY=dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd
export CLICKHOUSE_S3_BUCKET=telemetry-destination CLICKHOUSE_S3_PREFIX=destination
export CLICKHOUSE_S3_ACCESS_KEY_ID=GK333333333333333333333333
export CLICKHOUSE_S3_SECRET_ACCESS_KEY=cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc
"$vps_dir/clickhouse-restore.sh" "$incremental_backup"
assert_storage mosetta_s3 mosetta_s3_cache
fixture snapshot second-event > "$workspace/after.json"
cmp "$workspace/before.json" "$workspace/after.json"
if "$vps_dir/clickhouse-restore.sh" "$incremental_backup"; then
  printf '%s\n' 'Restore unexpectedly accepted a populated database.' >&2
  exit 1
fi
fixture after-restore > /dev/null
printf '%s\n' 'Local storage, full and incremental S3 backup, clean-volume restore, and 180-day MQL verified.'
