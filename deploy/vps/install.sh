#!/usr/bin/env sh
# Mosetta self-hosted VPS installer, upgrader, and multi-node worker helper.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/mosetta/mosetta/main/deploy/vps/install.sh | sh
#   sh install.sh [install | upgrade | add-worker | clickhouse-tools]
#
# Non-interactive overrides:
#   MOSETTA_DIR=/opt/mosetta PLATFORM_DOMAIN=example.com PROJECTS_DOMAIN=example.com
#   ENABLE_POCKET_ID=1 ENABLE_BACKUP=0 ENABLE_TELEMETRY=0 MOSETTA_VERSION=latest

set -eu

MOSETTA_DIR="${MOSETTA_DIR:-/opt/mosetta}"
MOSETTA_RAW_BASE="${MOSETTA_RAW_BASE:-https://raw.githubusercontent.com/mosetta/mosetta/main/deploy/vps}"
MOSETTA_VERSION="${MOSETTA_VERSION:-latest}"
CMD="${1:-install}"

info() { printf '[mosetta] %s\n' "$*"; }
fail() { printf '[mosetta] ERROR: %s\n' "$*" >&2; exit 1; }

require_docker() {
  command -v docker >/dev/null 2>&1 || fail "Docker is required. Install it first: https://docs.docker.com/engine/install/"
  docker compose version >/dev/null 2>&1 || fail "Docker Compose v2 plugin is required ('docker compose')."
}

rand_hex() {
  bytes="$1"
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex "$bytes"
  else
    od -An -tx1 -N "$bytes" /dev/urandom | tr -d ' \n'
  fi
}

rand_b64() {
  bytes="$1"
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 "$bytes" | tr -d '\n'
  else
    docker run --rm node:22-alpine node -e "process.stdout.write(require('node:crypto').randomBytes(${bytes}).toString('base64'))"
  fi
}

generate_es256_jwks() {
  docker run --rm node:22-alpine node -e '
    const crypto = require("node:crypto");
    const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = privateKey.export({ format: "jwk" });
    jwk.kid = "vps-k1";
    jwk.use = "sig";
    jwk.alg = "ES256";
    process.stdout.write(JSON.stringify({ keys: [jwk] }));
  '
}

prompt_val() {
  var_name="$1"
  prompt_text="$2"
  default_val="$3"
  eval "current_val=\${$var_name:-}"
  if [ -n "$current_val" ]; then
    return 0
  fi
  if [ -t 0 ]; then
    if [ -n "$default_val" ]; then
      printf '%s [%s]: ' "$prompt_text" "$default_val" >&2
    else
      printf '%s: ' "$prompt_text" >&2
    fi
    IFS= read -r answer || answer=""
    answer="${answer:-$default_val}"
  else
    answer="$default_val"
  fi
  eval "$var_name=\$answer"
}

download_file() {
  rel="$1"
  dest="$2"
  mkdir -p "$(dirname "$dest")"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "${MOSETTA_RAW_BASE}/${rel}" -o "$dest"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "${MOSETTA_RAW_BASE}/${rel}"
  else
    fail "Either curl or wget is required to download ${rel}"
  fi
}

cmd_clickhouse_tools() {
  for file in docker-compose.clickhouse-s3.yml clickhouse-backup.sh clickhouse-restore.sh \
    clickhouse/entrypoint.sh clickhouse/maintenance.sh clickhouse/client.xml \
    systemd/mosetta-clickhouse-backup.service systemd/mosetta-clickhouse-backup.timer; do
    download_file "$file" "${MOSETTA_DIR}/$file"
  done
  chmod +x "${MOSETTA_DIR}/clickhouse-backup.sh" "${MOSETTA_DIR}/clickhouse-restore.sh"
}

cmd_install() {
  require_docker
  info "Installing Mosetta self-hosted VPS into ${MOSETTA_DIR}"

  prompt_val PLATFORM_DOMAIN "Primary platform domain (e.g. mosetta.example.com)" ""
  [ -n "${PLATFORM_DOMAIN:-}" ] || fail "PLATFORM_DOMAIN is required"
  prompt_val PROJECTS_DOMAIN "Tenant sites domain (default: same as PLATFORM_DOMAIN)" "$PLATFORM_DOMAIN"

  prompt_val ENABLE_POCKET_ID "Enable built-in Pocket ID (OIDC with Passkeys)? (1=yes, 0=bring your own OIDC)" "1"
  if [ "$ENABLE_POCKET_ID" = "1" ]; then
    OIDC_ISSUER="https://idp.${PLATFORM_DOMAIN}"
    OIDC_CLIENT_ID=""
    OIDC_CLIENT_SECRET=""
    POCKET_ID_ENCRYPTION_KEY="$(rand_b64 32)"
  else
    prompt_val OIDC_ISSUER "External OIDC Issuer URL (e.g. https://id.example.com)" ""
    prompt_val OIDC_CLIENT_ID "External OIDC Client ID" ""
    prompt_val OIDC_CLIENT_SECRET "External OIDC Client Secret" ""
    POCKET_ID_ENCRYPTION_KEY=""
  fi

  prompt_val ENABLE_BACKUP "Enable automated offsite S3 backups (--profile backup)? (1=yes, 0=no)" "0"
  BACKUP_S3_ENDPOINT=""
  BACKUP_S3_BUCKET=""
  BACKUP_S3_REGION="auto"
  BACKUP_S3_ACCESS_KEY_ID=""
  BACKUP_S3_SECRET_ACCESS_KEY=""
  BACKUP_ENCRYPTION_KEY=""
  if [ "$ENABLE_BACKUP" = "1" ]; then
    prompt_val BACKUP_S3_ENDPOINT "Backup S3 endpoint URL (e.g. https://<account>.r2.cloudflarestorage.com)" ""
    prompt_val BACKUP_S3_BUCKET "Backup S3 bucket name" ""
    prompt_val BACKUP_S3_REGION "Backup S3 region" "auto"
    prompt_val BACKUP_S3_ACCESS_KEY_ID "Backup S3 access key ID" ""
    prompt_val BACKUP_S3_SECRET_ACCESS_KEY "Backup S3 secret access key" ""
    BACKUP_ENCRYPTION_KEY="$(rand_b64 32)"
  fi

  prompt_val ENABLE_TELEMETRY "Enable ClickHouse telemetry & tracing (--profile telemetry)? (1=yes, 0=no)" "0"
  CLICKHOUSE_PASSWORD=""
  TELEMETRY_INGEST_URL=""
  TELEMETRY_INGEST_SECRET=""
  if [ "$ENABLE_TELEMETRY" = "1" ]; then
    CLICKHOUSE_PASSWORD="$(rand_hex 24)"
    TELEMETRY_INGEST_URL="http://telemetry-ingest:9100"
    TELEMETRY_INGEST_SECRET="$(rand_hex 32)"
  fi

  mkdir -p "$MOSETTA_DIR"
  info "Downloading Docker Compose release stack and config files..."
  download_file "docker-compose.release.yml" "${MOSETTA_DIR}/docker-compose.yml"
  download_file "docker-compose.cluster.yml" "${MOSETTA_DIR}/docker-compose.cluster.yml"
  download_file "public-egress.mjs" "${MOSETTA_DIR}/public-egress.mjs"
  download_file "Caddyfile" "${MOSETTA_DIR}/Caddyfile"
  download_file "edge-upstreams.caddy" "${MOSETTA_DIR}/edge-upstreams.caddy"
  download_file "garage.toml" "${MOSETTA_DIR}/garage.toml"
  download_file "nats.conf" "${MOSETTA_DIR}/nats.conf"
  download_file "telemetry/clickhouse-low-mem.xml" "${MOSETTA_DIR}/telemetry/clickhouse-low-mem.xml"

  cmd_clickhouse_tools

  ENV_PATH="${MOSETTA_DIR}/.env"
  if [ -f "$ENV_PATH" ]; then
    info "Existing ${ENV_PATH} found — preserving existing secrets."
  else
    info "Generating cryptographic keys into ${ENV_PATH}..."
    GARAGE_RPC_SECRET="$(rand_hex 32)"
    GARAGE_ADMIN_TOKEN="$(rand_hex 32)"
    S3_ACCESS_KEY_ID="GK$(rand_hex 12)"
    S3_SECRET_ACCESS_KEY="$(rand_hex 32)"
    S3_PUBLIC_READ_ACCESS_KEY_ID="GK$(rand_hex 12)"
    S3_PUBLIC_READ_SECRET_ACCESS_KEY="$(rand_hex 32)"
    SECRETS_KEY="$(rand_b64 32)"
    PLATFORM_INTERNAL_SECRET="$(rand_hex 32)"
    IDENTITY_INTERNAL_SECRET="$(rand_hex 32)"
    PREVIEW_SIGNING_KEY="$(rand_hex 32)"
    COOKIE_SIGNING_KEY="$(rand_hex 32)"
    IDENTITY_SIGNING_KEYS="$(generate_es256_jwks)"

    umask 077
    cat > "$ENV_PATH" <<EOF
MOSETTA_VERSION=${MOSETTA_VERSION}
PLATFORM_DOMAIN=${PLATFORM_DOMAIN}
PROJECTS_DOMAIN=${PROJECTS_DOMAIN}
HTTP_PORT=80
HTTPS_PORT=443

SQLD_URL=http://sqld:8080
SQLD_NAMESPACE_URL=http://caddy:8082
SQLD_NAMESPACE_MODE=path
SQLD_ADMIN_URL=http://sqld:8081
SQLD_LOG_LEVEL=info

S3_INTERNAL_ENDPOINT=http://garage:3900
S3_MUTABLE_OBJECTS_SQL=1
S3_PUBLIC_ENDPOINT=https://s3.${PLATFORM_DOMAIN}
S3_ACCESS_KEY_ID=${S3_ACCESS_KEY_ID}
S3_SECRET_ACCESS_KEY=${S3_SECRET_ACCESS_KEY}
S3_PUBLIC_READ_ACCESS_KEY_ID=${S3_PUBLIC_READ_ACCESS_KEY_ID}
S3_PUBLIC_READ_SECRET_ACCESS_KEY=${S3_PUBLIC_READ_SECRET_ACCESS_KEY}
S3_REGION=auto
S3_BUCKET_PROJECTS=mosetta-projects
S3_BUCKET_CODE=mosetta-code
S3_BUCKET_CODE_PRIVATE=mosetta-code-private
S3_BUCKET_CDN=mosetta-cdn
CODE_PUBLIC_ORIGIN=https://code.${PLATFORM_DOMAIN}
CDN_PUBLIC_ORIGIN=https://cdn.${PLATFORM_DOMAIN}
GARAGE_RPC_SECRET=${GARAGE_RPC_SECRET}
GARAGE_ADMIN_TOKEN=${GARAGE_ADMIN_TOKEN}

SECRETS_KEY=${SECRETS_KEY}
PLATFORM_INTERNAL_SECRET=${PLATFORM_INTERNAL_SECRET}
IDENTITY_INTERNAL_SECRET=${IDENTITY_INTERNAL_SECRET}
IDENTITY_ACTIVE_KID=vps-k1
IDENTITY_SIGNING_KEYS='${IDENTITY_SIGNING_KEYS}'
IDENTITY_AUDIENCE=mosetta:vps
PREVIEW_SIGNING_KEY=${PREVIEW_SIGNING_KEY}
COOKIE_SIGNING_KEY=${COOKIE_SIGNING_KEY}

OIDC_ISSUER=${OIDC_ISSUER}
OIDC_CLIENT_ID=${OIDC_CLIENT_ID}
OIDC_CLIENT_SECRET=${OIDC_CLIENT_SECRET}
OIDC_IDENTITY_ADAPTER=none
POCKET_ID_ENCRYPTION_KEY=${POCKET_ID_ENCRYPTION_KEY}

BACKUP_S3_ENDPOINT=${BACKUP_S3_ENDPOINT}
BACKUP_S3_BUCKET=${BACKUP_S3_BUCKET}
BACKUP_S3_REGION=${BACKUP_S3_REGION}
BACKUP_S3_ACCESS_KEY_ID=${BACKUP_S3_ACCESS_KEY_ID}
BACKUP_S3_SECRET_ACCESS_KEY=${BACKUP_S3_SECRET_ACCESS_KEY}
BACKUP_ENCRYPTION_KEY=${BACKUP_ENCRYPTION_KEY}
BACKUP_INTERVAL_MINUTES=360
BACKUP_RETENTION_COUNT=30

TELEMETRY_INGEST_URL=${TELEMETRY_INGEST_URL}
TELEMETRY_INGEST_SECRET=${TELEMETRY_INGEST_SECRET}
TELEMETRY_BROWSER_INGEST_URL=/__mosetta__/t
CLICKHOUSE_DATABASE=mosetta_telemetry
CLICKHOUSE_USER=mosetta
CLICKHOUSE_PASSWORD=${CLICKHOUSE_PASSWORD}
EOF
    chmod 600 "$ENV_PATH"
  fi

  PROFILES=""
  [ "$ENABLE_POCKET_ID" = "1" ] && PROFILES="$PROFILES --profile idp"
  [ "$ENABLE_BACKUP" = "1" ] && PROFILES="$PROFILES --profile backup"
  [ "$ENABLE_TELEMETRY" = "1" ] && PROFILES="$PROFILES --profile telemetry"

  info "Starting Mosetta stack..."
  # shellcheck disable=SC2086
  (cd "$MOSETTA_DIR" && docker compose $PROFILES pull && docker compose $PROFILES up -d)

  info ""
  info "Mosetta is starting up!"
  info "  Platform Cabinet: https://platform.${PLATFORM_DOMAIN}"
  info "  DNS records required (pointing to this VPS IP):"
  info "    A  ${PLATFORM_DOMAIN}   -> <this VPS IP>"
  info "    A  *.${PLATFORM_DOMAIN} -> <this VPS IP>"
  if [ "$ENABLE_POCKET_ID" = "1" ]; then
    info "  Pocket ID setup:  https://idp.${PLATFORM_DOMAIN}/setup"
    info "    Create an OIDC client with callback https://auth.${PLATFORM_DOMAIN}/callback/oidc"
    info "    and set OIDC_CLIENT_ID / OIDC_CLIENT_SECRET in ${ENV_PATH}, then run:"
    info "    cd ${MOSETTA_DIR} && docker compose up -d edge-runtime"
  fi
  if [ "$ENABLE_BACKUP" = "1" ] && [ -n "$BACKUP_ENCRYPTION_KEY" ]; then
    info ""
    info "  IMPORTANT — Save this BACKUP_ENCRYPTION_KEY in your password manager (shown once):"
    info "    ${BACKUP_ENCRYPTION_KEY}"
  fi
}

cmd_upgrade() {
  require_docker
  [ -f "${MOSETTA_DIR}/docker-compose.yml" ] || fail "No installation found in ${MOSETTA_DIR}"
  info "Upgrading Mosetta in ${MOSETTA_DIR}..."
  (cd "$MOSETTA_DIR" && docker compose pull && docker compose up -d)
  info "Upgrade complete (init container applied any new migrations and system bundles)."
}

cmd_add_worker() {
  [ -f "${MOSETTA_DIR}/.env" ] || fail "Run install first (${MOSETTA_DIR}/.env not found)"
  prompt_val CLUSTER_BIND_IP "Primary VPS private mesh IP (WireGuard/Tailscale/VPC, e.g. 10.10.0.1)" ""
  [ -n "${CLUSTER_BIND_IP:-}" ] || fail "CLUSTER_BIND_IP is required (never use 0.0.0.0 on a public VPS)"
  prompt_val WORKER_BIND_IP "New Worker VPS private mesh IP (e.g. 10.10.0.2)" ""
  [ -n "${WORKER_BIND_IP:-}" ] || fail "WORKER_BIND_IP is required"
  prompt_val WORKER_NODE_ID "Worker node ID (e.g. vps-worker-2)" "vps-worker-2"

  info ""
  info "=== Step 1: On this Primary VPS (${CLUSTER_BIND_IP}) ==="
  info "Ensure CLUSTER_BIND_IP=${CLUSTER_BIND_IP} and a random NATS_AUTH_TOKEN are set in ${MOSETTA_DIR}/.env, then run:"
  info "  cd ${MOSETTA_DIR} && docker compose -f docker-compose.yml -f docker-compose.cluster.yml up -d"
  info ""
  info "=== Step 2: On the new Worker VPS (${WORKER_BIND_IP}) ==="
  info "Copy the shared secrets from Primary ${MOSETTA_DIR}/.env into /opt/mosetta-worker/.env.worker, set:"
  info "  PRIMARY_HOST=${CLUSTER_BIND_IP}"
  info "  WORKER_BIND_IP=${WORKER_BIND_IP}"
  info "  VPS_NODE_ID=${WORKER_NODE_ID}"
  info "Then download and start docker-compose.worker.yml:"
  info "  mkdir -p /opt/mosetta-worker && cd /opt/mosetta-worker"
  info "  curl -fsSL ${MOSETTA_RAW_BASE}/docker-compose.worker.yml -o docker-compose.worker.yml"
  info "  curl -fsSL ${MOSETTA_RAW_BASE}/public-egress.mjs -o public-egress.mjs"
  info "  curl -fsSL ${MOSETTA_RAW_BASE}/Caddyfile.worker -o Caddyfile.worker"
  info "  docker compose -p mosetta-worker -f docker-compose.worker.yml --env-file .env.worker up -d"
  info ""
  info "=== Step 3: Add worker to Caddy round-robin on Primary VPS ==="
  info "Append ${WORKER_BIND_IP}:9000 to ${MOSETTA_DIR}/edge-upstreams.caddy and reload Caddy:"
  info "  cd ${MOSETTA_DIR} && docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile"
}

case "$CMD" in
  install) cmd_install ;;
  upgrade) cmd_upgrade ;;
  add-worker) cmd_add_worker ;;
  clickhouse-tools) cmd_clickhouse_tools ;;
  *) fail "Unknown command '${CMD}'. Usage: install.sh [install | upgrade | add-worker | clickhouse-tools]" ;;
esac
