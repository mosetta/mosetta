#!/bin/sh
set -eu

fail() { printf '%s\n' "$*" >&2; exit 1; }
query() { clickhouse-client --config-file /opt/mosetta-clickhouse/client.xml --query "$1"; }
valid_name() {
  case "$1" in *[!A-Za-z0-9_-]*) return 1 ;; esac
  printf '%s' "$1" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'
}

action=$1
shift
backup_url=${CLICKHOUSE_BACKUP_S3_URL:-}
backup_url=${backup_url%/}
[ -n "$backup_url" ] || fail "Configure CLICKHOUSE_BACKUP_S3_URL and load docker-compose.clickhouse-s3.yml."
# The server startup validates the S3 URL before any client can connect.
db=${CLICKHOUSE_DB:-mosetta_telemetry}
case "$db" in
  [0-9]*|*[!A-Za-z0-9_]*) fail "CLICKHOUSE_DATABASE must be a SQL identifier." ;;
esac

umask 077
state_dir=/var/lib/clickhouse/.mosetta-backups
mkdir -p "$state_dir"
exec 9>"$state_dir/lock"
flock -n 9 || fail "A ClickHouse backup or restore is already running."

case "$action" in
  backup)
    [ "$#" -eq 0 ] || { [ "$#" -eq 1 ] && [ "$1" = "--full" ]; } ||
      fail "Usage: clickhouse-backup.sh [--full]"
    target=$(printf '%s\n%s' "$backup_url" "$db" | sha256sum | cut -d ' ' -f 1)
    latest="$state_dir/$target"
    id="$(date -u +%Y%m%dT%H%M%SZ)-$(cat /proc/sys/kernel/random/uuid)"
    # Stream across buckets and providers, including endpoints with limited CopyObject support.
    settings='allow_s3_native_copy = 0'
    if [ "$#" -eq 0 ] && [ -f "$latest" ]; then
      base=$(cat "$latest")
      valid_name "$base" || fail "Invalid last backup ID. Use --full to start a new chain."
      settings="$settings, base_backup = S3('$backup_url/$base')"
    fi
    query "SYSTEM FLUSH ASYNC INSERT QUEUE" >/dev/null
    result=$(query "BACKUP DATABASE \`$db\` TO S3('$backup_url/$id') SETTINGS $settings")
    printf '%s\n' "$result" >&2
    [ "$(printf '%s' "$result" | cut -f 2)" = "BACKUP_CREATED" ] || fail "ClickHouse did not confirm the backup."
    printf '%s\n' "$id" > "$latest.tmp"
    mv "$latest.tmp" "$latest"
    printf '%s\n' "$id"
    ;;
  restore)
    [ "$#" -eq 1 ] && valid_name "$1" || fail "Usage: clickhouse-restore.sh BACKUP_ID"
    tables=$(query "SELECT count() FROM system.tables WHERE database = '$db'")
    [ "$tables" -eq 0 ] || fail "Restore requires an empty database. Stop ingestion and use a clean ClickHouse volume."
    policy=default
    if [ -n "${CLICKHOUSE_S3_ENDPOINT:-}" ]; then policy=mosetta_s3; fi
    result=$(query "RESTORE DATABASE \`$db\` FROM S3('$backup_url/$1') SETTINGS allow_s3_native_copy = 0, storage_policy = '$policy', create_table = 'create'")
    printf '%s\n' "$result"
    [ "$(printf '%s' "$result" | cut -f 2)" = "RESTORED" ] || fail "ClickHouse did not confirm the restore."
    ;;
  *) fail "Unknown ClickHouse maintenance action." ;;
esac
