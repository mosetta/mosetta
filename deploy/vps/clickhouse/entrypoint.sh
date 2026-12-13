#!/bin/sh
set -eu

valid_url_chars() {
  case "$1" in *[!A-Za-z0-9._:/-]*) return 1 ;; esac
}

fail() { printf '%s\n' "$*" >&2; exit 1; }

valid_path() {
  case "/$1/" in
    *[!A-Za-z0-9_./-]*|*/./*|*/../*|*//*) return 1 ;;
  esac
  printf '%s\n' "$1" | grep -Eq '^[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)*$'
}

data_dir=/var/lib/clickhouse
config=/etc/clickhouse-server/config.d/90-mosetta-s3.xml
storage_marker="$data_dir/.mosetta-s3-disk"
endpoint=${CLICKHOUSE_S3_ENDPOINT:-}
bucket=${CLICKHOUSE_S3_BUCKET:-}
prefix=${CLICKHOUSE_S3_PREFIX:-}
access_key=${CLICKHOUSE_S3_ACCESS_KEY_ID:-}
secret_key=${CLICKHOUSE_S3_SECRET_ACCESS_KEY:-}
live_url=
if [ -n "$endpoint$bucket$prefix$access_key$secret_key${CLICKHOUSE_S3_REGION:-}" ]; then
  valid_url_chars "$endpoint" && printf '%s' "$endpoint" | grep -Eq '^https?://[A-Za-z0-9.-]+(:[0-9]+)?/?$' ||
    fail "Set CLICKHOUSE_S3_ENDPOINT to the HTTP(S) origin of the S3 service."
  case "$bucket" in *[!a-z0-9.-]*) fail "Invalid CLICKHOUSE_S3_BUCKET." ;; esac
  printf '%s' "$bucket" | grep -Eq '^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$' ||
    fail "Set CLICKHOUSE_S3_BUCKET to a valid bucket name."
  [ -n "$access_key" ] && [ -n "$secret_key" ] || fail "Set both ClickHouse data S3 keys."
  prefix=${prefix:-mosetta-clickhouse}
  prefix=${prefix%/}
  valid_path "$prefix" || fail "Invalid CLICKHOUSE_S3_PREFIX."
  live_url="${endpoint%/}/$bucket/$prefix/"
fi

backup_url=${CLICKHOUSE_BACKUP_S3_URL:-}
if [ -n "$backup_url${CLICKHOUSE_BACKUP_S3_ACCESS_KEY_ID:-}${CLICKHOUSE_BACKUP_S3_SECRET_ACCESS_KEY:-}${CLICKHOUSE_BACKUP_S3_REGION:-}" ]; then
  backup_url=${backup_url%/}
  valid_url_chars "$backup_url" && printf '%s' "$backup_url" | grep -Eq '^https?://[A-Za-z0-9.-]+(:[0-9]+)?/[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]/' &&
    valid_path "${backup_url#*://*/}" || fail "Set CLICKHOUSE_BACKUP_S3_URL to an HTTP(S) origin, bucket and backup prefix."
  [ -n "${CLICKHOUSE_BACKUP_S3_ACCESS_KEY_ID:-}" ] && [ -n "${CLICKHOUSE_BACKUP_S3_SECRET_ACCESS_KEY:-}" ] ||
    fail "Set both ClickHouse backup S3 keys."
  if [ -n "$live_url" ]; then
    case "$backup_url/" in "$live_url"*) fail "Use separate data and backup S3 prefixes." ;; esac
    case "$live_url" in "$backup_url/"*) fail "Use separate data and backup S3 prefixes." ;; esac
  fi
fi

# A different default storage policy can hide parts on an initialized volume.
if [ -f "$storage_marker" ]; then
  [ "$live_url" = "$(cat "$storage_marker")" ] ||
    fail "This ClickHouse volume belongs to a different S3 data path. Restore into a fresh volume."
elif [ -n "$live_url" ] && { [ -d "$data_dir/store" ] || [ -d "$data_dir/metadata" ]; }; then
  fail "This ClickHouse volume was initialized with local storage. Restore into a fresh volume to enable S3."
fi

rm -f "$config"
if [ -n "$live_url$backup_url" ]; then
  {
    printf '<clickhouse>\n'
    if [ -n "$live_url" ]; then
      cat <<EOF_XML
  <storage_configuration>
    <disks>
      <mosetta_s3 hide_in_preprocessed="true">
        <type>s3</type>
        <endpoint>$live_url</endpoint>
        <region from_env="CLICKHOUSE_S3_REGION"/>
        <access_key_id from_env="CLICKHOUSE_S3_ACCESS_KEY_ID"/>
        <secret_access_key from_env="CLICKHOUSE_S3_SECRET_ACCESS_KEY"/>
        <use_environment_credentials>false</use_environment_credentials>
      </mosetta_s3>
      <mosetta_s3_cache>
        <type>cache</type>
        <disk>mosetta_s3</disk>
        <path>/var/lib/clickhouse/caches/mosetta-s3/</path>
        <max_size from_env="CLICKHOUSE_CACHE_MAX_SIZE"/>
      </mosetta_s3_cache>
    </disks>
    <policies>
      <mosetta_s3>
        <volumes>
          <main><disk>mosetta_s3_cache</disk></main>
        </volumes>
      </mosetta_s3>
    </policies>
  </storage_configuration>
  <merge_tree><storage_policy>mosetta_s3</storage_policy></merge_tree>
EOF_XML
    fi
    if [ -n "$backup_url" ]; then
      cat <<EOF_XML
  <s3>
    <mosetta_backup hide_in_preprocessed="true">
      <endpoint>$backup_url/</endpoint>
      <region from_env="CLICKHOUSE_BACKUP_S3_REGION"/>
      <access_key_id from_env="CLICKHOUSE_BACKUP_S3_ACCESS_KEY_ID"/>
      <secret_access_key from_env="CLICKHOUSE_BACKUP_S3_SECRET_ACCESS_KEY"/>
      <use_environment_credentials>false</use_environment_credentials>
    </mosetta_backup>
  </s3>
EOF_XML
    fi
    printf '</clickhouse>\n'
  } > "$config"
fi

if [ -n "$live_url" ] && [ ! -f "$storage_marker" ]; then
  printf '%s\n' "$live_url" > "$storage_marker.tmp"
  mv "$storage_marker.tmp" "$storage_marker"
fi

exec /entrypoint.sh "$@"
