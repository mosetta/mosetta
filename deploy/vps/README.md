# Self-Hosted VPS Deployment

Run the full Mosetta platform on any Linux VPS (or single VM) with Docker Compose — zero
Cloudflare bindings, zero Durable Objects.

## Quick Install (Docker Only — Recommended)

No `git`, `Node.js`, or `pnpm` is required on the VPS. Point `A` records for `<PLATFORM_DOMAIN>`
and `*.<PLATFORM_DOMAIN>` at your VPS IP and run:

```sh
curl -fsSL https://raw.githubusercontent.com/mosetta/mosetta/main/deploy/vps/install.sh | sh
```

The interactive installer generates all cryptographic secrets into `/opt/mosetta/.env`, optionally
enables the built-in **Pocket ID** OIDC server (`--profile idp`), automated offsite S3 backups
(`--profile backup`), and ClickHouse telemetry (`--profile telemetry`), downloads
`docker-compose.release.yml`, and starts the stack using prebuilt multi-arch images from
`ghcr.io/mosetta/*`. The `init` container automatically bootstraps Garage, applies all SQL
migrations, and uploads system bundles on both first boot and every upgrade:

```sh
# Zero-manual-steps upgrade
sh /opt/mosetta/install.sh upgrade
# (or: cd /opt/mosetta && docker compose pull && docker compose up -d)

# Print step-by-step instructions to join a second VPS worker node
sh /opt/mosetta/install.sh add-worker
```

## Architecture

| Service | Image | Exposure | Purpose |
|---|---|---|---|
| `caddy` | `caddy:2-alpine` | Ports `80`, `443` | Automatic TLS (`on_demand_tls`), reverse proxy for apps + public S3 buckets |
| `init` *(release)* | `ghcr.io/mosetta/init` | One-shot | Idempotent Garage setup, SQL migrations, and prebuilt system bundle upload |
| `edge-runtime` | `ghcr.io/mosetta/runtime` *(or `supabase/edge-runtime`)* | Internal (`9000`) | Runs `vpsMainWorker` and isolated per-site worker lines |
| `sqld` | `ghcr.io/tursodatabase/libsql-server:latest` | Internal (`8080`, `8081`) | Multi-tenant SQLite over Hrana HTTP (`/v2/pipeline`) |
| `garage` | `dxflrs/garage:v2.0.0` | Internal (`3900`, `3902`, `3903`) | Lightweight Rust S3 storage + static bucket web server |
| `pocket-id` *(optional)* | `ghcr.io/pocket-id/pocket-id:v1` | Internal (`1411`) | Built-in OIDC identity provider with Passkeys (`--profile idp`) |
| `backup` *(optional)* | `ghcr.io/mosetta/backup` | Internal | Automated offsite S3 backups & site export/import (`--profile backup`) |
| `builder` *(optional)* | `ghcr.io/mosetta/builder` | Internal (`8080`) | Cloud Forge container for custom tile palettes (`--profile builder`) |
| `telemetry-ingest` *(optional)* | `ghcr.io/mosetta/telemetry` | Internal (`9100`) | ClickHouse telemetry & tracing pipeline (`--profile telemetry`) |

## Prerequisites (Building from Source)

- Docker 24+ and Docker Compose v2+
- Node 22+ (to build the VPS bundle and run `bootstrap.mjs`)
- DNS records pointing to your VPS IP:
  - `A` / `AAAA`: `<PLATFORM_DOMAIN>`, `platform.<PLATFORM_DOMAIN>`, `auth.<PLATFORM_DOMAIN>`,
    `api.<PLATFORM_DOMAIN>`, `code.<PLATFORM_DOMAIN>`, `cdn.<PLATFORM_DOMAIN>`, `s3.<PLATFORM_DOMAIN>`
  - Wildcard `A` / `AAAA`: `*.<PROJECTS_DOMAIN>` (plus `A` / `AAAA` or `CNAME` records for any custom site domains)
- An OIDC provider (Pocket ID, Authentik, Keycloak, Google, WorkOS, etc.) with callback URL
  `https://auth.<PLATFORM_DOMAIN>/callback/oidc`.

## Step-by-Step Deployment

### 1. Build the VPS main worker bundle

From the repository root:

```sh
pnpm run vps:bundle
```

This outputs `packages/vps/dist/main/index.js`, mounted read-only into `edge-runtime`.

### 2. Create `.env` and generate cryptographic secrets

```sh
cp deploy/vps/.env.example deploy/vps/.env
# Edit PLATFORM_DOMAIN, PROJECTS_DOMAIN, and OIDC_* values in deploy/vps/.env
node deploy/vps/bootstrap.mjs --init-env --only-init-env
```

### 3. Start the stack

```sh
docker compose -f deploy/vps/docker-compose.yml up -d
```

To include the Cloud Forge palette builder container:

```sh
docker compose -f deploy/vps/docker-compose.yml --profile builder up -d
```

The builder service is a trusted broker with access to the local Docker socket. Keep port 8080 on the private platform network. It creates a new, unprivileged container for each job using the broker's image by digest. Jobs have a read-only root filesystem, a 1 GiB temporary filesystem, 2 GiB of RAM, one CPU, and a ten-minute deadline. Source builds can download packages from the public npm registry through a dedicated socket. The job receives neither Docker credentials nor the Docker socket. Set `BUILDER_VERSION=0.0.14` when upgrading an existing installation with a pinned builder version.

For `stage-vps`, select `Deploy stages` in the OSS repository, set `target=stage-vps`, and pass the tested OSS commit as `ref`. The workflow builds the broker image on each host and copies its Compose files, `public-egress.mjs`, and the bundled registry preparation command. The primary prepares the Garage public-reader identity and applies registry migrations. The worker verifies its access and schema. Each node then recreates the broker and egress before switching its edge runtime. Each edge checks the broker's version on its dedicated `mosetta-build-broker` alias and reaches the local egress service. The worker retires the legacy `vps-builder-1` after its new route passes.

The primary uses project `vps` and its operator override before `docker-compose.stage-isolation.yml`. The worker uses project `mosetta-worker` and `.env.worker`. For a manual rollout from the tested OSS checkout, set `STAGE_PRIMARY` and `STAGE_WORKER` to the corresponding SSH aliases. `VPS_USER` and `VPS_SSH_IDENTITY_FILE` override the local SSH configuration when set.

On an existing stage cluster, set the GitHub environment variable `STAGE_MUTABLE_OBJECTS_SQL=1` when you schedule the migration. Keep this value for subsequent deployments. Set the same variable in the shell for a manual deployment:

```sh
set -e
stage_build_dir=$(mktemp -d)
corepack pnpm run vps:bundle
node packages/cli/bin/mosetta.mjs build --root apps/api --out packages/vps/dist/stage-api --standalone --no-showcase
mkdir "$stage_build_dir/source"
git archive HEAD | tar -xf - -C "$stage_build_dir/source"
(cd "$stage_build_dir/source" && corepack pnpm install --frozen-lockfile && corepack pnpm --filter @mosetta/builder deploy --prod "$stage_build_dir/context")
export STAGE_BUILDER_ARCHIVE="$stage_build_dir/builder.tgz"
COPYFILE_DISABLE=1 tar --no-xattrs -czf "$STAGE_BUILDER_ARCHIVE" -C "$stage_build_dir/context" .
STAGE_MUTABLE_OBJECTS_SQL=1 VPS_PRIMARY="${STAGE_PRIMARY:?}" VPS_WORKER="${STAGE_WORKER:?}" \
  bash .github/scripts/deployStageVps.sh cluster
```

The first switch to SQL mode or to a new code-store contract requires a maintenance window. The cluster command prepares both nodes, stops and removes both edge containers, then records SQL mode in the primary's `.env` and worker's `.env.worker` before either edge starts. Compose can subsequently recreate either node with no deployment shell. On the primary, the command validates the change to the Caddyfile selected by Compose and saves the previous file with the suffix `.pre-sql`. Both nodes must pass SQL readiness and serve the same ETag and body SHA-256 for both platform indexes. Conditional requests must return 304. Once both nodes serve the new storage contract, the primary publishes the prebuilt private system API through the shared release implementation. A conflict or incomplete publication keeps the rollout incomplete; repeating the same build is safe.

On subsequent releases the cluster command updates the primary first, verifies its SQL readiness, then updates the worker. This path requires both completion records, live SQL readiness on both nodes, and primary Caddy serving the validated ingress configuration with two independently ready SQL upstreams. Caddy stays running during the rolling update. If either node loses SQL readiness or Caddy's active configuration needs repair, the preflight falls back to the maintenance window procedure.

If interrupted, rerun the cluster command with SQL mode enabled and the same tested checkout. A failed rolling step leaves the peer in service, and a retry selects the procedure using fresh checks. To revert an application change after enabling SQL mode, use a tested checkout that supports the active code-store contract on both nodes, including its release bindings and draft pointers. The old Garage objects may be stale once a writer has used SQL.

The stage workflow runs `stage-data-prepare primary` before restarting the first edge. It requires the existing registry baseline, the four configured Garage buckets and the primary's `GARAGE_ADMIN_TOKEN`. It applies outstanding registry migrations atomically and provisions the dedicated `mosetta-public-read` key. Both nodes use the existing `PLATFORM_INTERNAL_SECRET` to derive that key or the same explicitly provisioned `S3_PUBLIC_READ_ACCESS_KEY_ID` and `S3_PUBLIC_READ_SECRET_ACCESS_KEY` pair. The worker uses `PRIMARY_HOST` on WireGuard and checks both its local SQL replica and the primary. Each node signs bucket HEAD requests to verify public access and private denial. The workflow preserves operator environment files and system-site data.

### 4. Bootstrap Garage, database migrations, and system projects

```sh
node deploy/vps/bootstrap.mjs
```

`bootstrap.mjs` is idempotent:
1. Initializes the single-node Garage v2 cluster layout (if not yet assigned).
2. Creates `mosetta-projects`, `mosetta-code`, and `mosetta-cdn` buckets, mints a platform S3 key,
   saves `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` into `.env` if unset, and enables public read
   via Garage `s3_web` on `mosetta-code` and `mosetta-cdn`.
3. Recreates `edge-runtime` if new S3 credentials were written to `.env`.
4. Applies all SQL migrations from `packages/tenancy/migrations/` onto `sqld`.
5. Ensures the system `cabinet` and `template` projects exist.
6. Verifies `GET /__mosetta_vps_health__` returns `{ ok: true, mode: "vps", devIdp: false }`.

## Switching to External S3

To use AWS S3, Yandex Object Storage, Hetzner Object Storage, or Cloudflare R2 instead of bundled Garage:

1. Create three buckets matching `S3_BUCKET_PROJECTS`, `S3_BUCKET_CODE`, and `S3_BUCKET_CDN`.
2. Make `S3_BUCKET_CODE` and `S3_BUCKET_CDN` publicly readable (with CORS `GET/HEAD/OPTIONS` and
   `Cache-Control: no-cache` for `index.json` and `deps/index.json`).
3. Enable CORS `PUT` on `S3_BUCKET_PROJECTS` for direct browser media uploads.
4. Set `S3_INTERNAL_ENDPOINT`, `S3_PUBLIC_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`,
   `S3_REGION`, `CODE_PUBLIC_ORIGIN`, and `CDN_PUBLIC_ORIGIN` in `deploy/vps/.env`.
5. Run `node deploy/vps/bootstrap.mjs --skip-garage`.

## Automatic TLS for `*.<PROJECTS_DOMAIN>` & Custom Domains

`deploy/vps/Caddyfile` enables Caddy's **`on_demand_tls`** out of the box using the standard
`caddy:2-alpine` image — no custom Caddy build or DNS provider API token is required:

1. Core platform hosts (`<PLATFORM_DOMAIN>`, `platform.*`, `auth.*`, `api.*`, `s3.*`, `code.*`,
   `cdn.*`) obtain standard Let's Encrypt certificates automatically.
2. Any `*.<PROJECTS_DOMAIN>` site subdomain or custom domain hits the catch-all `https://` block
   with `tls { on_demand }`. Before issuing a certificate, Caddy calls
   `http://edge-runtime:9000/__mosetta_vps_tls_ask__?domain=<host>` over the private Docker bridge.
3. `edge-runtime` returns `200 OK` only for system hosts, active shared project subdomains, and
   verified custom domains (`404` otherwise, preventing ACME rate-limit abuse). External requests
   to `/__mosetta_vps_tls_ask__` are rejected with `403` at both Caddy and `edge-runtime`.
4. To attach a custom domain to a site, point its `A` / `AAAA` (or `CNAME`) record at your VPS and
   complete the DNS TXT verification in Mosetta Cabinet — HTTPS activates automatically on the
   first request.

### Optional: DNS-01 Wildcard Certificate for `*.<PROJECTS_DOMAIN>`

Advanced operators hosting hundreds of project subdomains who prefer a single wildcard certificate
for `*.<PROJECTS_DOMAIN>` (while keeping `https://` `on_demand` for custom domains) can build
Caddy with their DNS provider module (e.g. `caddy-dns/cloudflare`, `caddy-dns/hetzner`,
`caddy-dns/route53`) and add an explicit site block to `deploy/vps/Caddyfile`:

```caddyfile
*.{$PROJECTS_DOMAIN} {
	tls {
		dns cloudflare {env.CLOUDFLARE_API_TOKEN}
	}
	import mosetta_edge
}
```

## Horizontal Scaling (1 VPS → 2 VPS → 3+ VPS)

Mosetta scales out without switching databases or re-architecting your stack:

- **1 VPS (default):** `docker compose -f deploy/vps/docker-compose.yml up -d` — everything on one box (~500 MiB RAM).
- **2+ VPS (add compute & local read-replicas in minutes):**
  1. Connect your VPS nodes over a private mesh (e.g. WireGuard `10.10.0.1`, `10.10.0.2`, ... or private VPC).
  2. On the **Primary VPS**, set `CLUSTER_BIND_IP=10.10.0.1` and a random `NATS_AUTH_TOKEN` in `deploy/vps/.env`, then start with the cluster overlay:
     ```sh
     docker compose -f deploy/vps/docker-compose.yml -f deploy/vps/docker-compose.cluster.yml up -d
     ```
     This launches **NATS (WebSocket + JetStream)** for distributed rate limiting and instant cross-node cache invalidation, and exposes `sqld` gRPC (`:5001`), `sqld` admin (`:8081`), `garage` (`:3900`/`:3902`), `nats` (`:8080`), and `clickhouse` (`:8123`) strictly on `CLUSTER_BIND_IP`.
  3. On each **Worker VPS**, copy `deploy/vps/.env.worker.example` to `deploy/vps/.env.worker`, set `PRIMARY_HOST=10.10.0.1`, `WORKER_BIND_IP=10.10.0.2`, `VPS_NODE_ID=vps-worker-2`, plus the shared keys from Primary `.env`, and run:
     ```sh
     docker compose -f deploy/vps/docker-compose.worker.yml --env-file deploy/vps/.env.worker up -d
     ```
     Each worker automatically runs its own stateless `edge-runtime` plus a local **`sqld` read-replica** (`SQLD_NODE=replica`, sub-millisecond local reads + transparent write forwarding to Primary over gRPC).
  4. Register the worker in `deploy/vps/edge-upstreams.caddy` on the Primary VPS and reload Caddy with zero downtime:
     ```caddyfile
     to edge-runtime:9000 10.10.0.2:9000
     ```
     ```sh
     docker compose -f deploy/vps/docker-compose.yml exec caddy caddy reload --config /etc/caddy/Caddyfile
     ```
     Caddy actively probes `/__mosetta_vps_health__` every 5s and automatically removes unhealthy workers from rotation.
- **3+ VPS (full storage & telemetry HA):**
  - **Garage v2:** assign 3+ zones in `garage layout` with `replication_factor = 3` (survives any node outage for both reads and writes), or point `.env` to external S3/R2.
  - **Per-project SQLite sharding:** set `SQLD_SHARDS` to distribute `app-*`/`internal-*` tenant databases linearly across multiple `sqld` shard primaries (`HranaShardRouter`).
  - **ClickHouse:** enable ClickHouse Keeper + `ReplicatedMergeTree` via `ClickHouseSqlBuilder.migrations({ cluster, replicated: true })`.

## Backups, VPS Migration & Site Export/Import

Mosetta includes a zero-external-tools backup & portability sidecar (`@mosetta/backup`, `--profile backup`)
that backs up your entire VPS into any S3-compatible bucket (Cloudflare R2, Backblaze B2, AWS S3,
Hetzner Object Storage, Yandex Object Storage) and exports/imports individual sites as open-protocol
`.tar.gz` archives.

### 1. Automated offsite backups (S3 + sqld + encrypted `.env`)

Set `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET`, `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY`,
and a strong `BACKUP_ENCRYPTION_KEY` (store it in your password manager!) in `deploy/vps/.env`, then start:

```sh
docker compose -f deploy/vps/docker-compose.yml --profile backup up -d
```

Every `BACKUP_INTERVAL_MINUTES` (default `360` = 6 hours), the sidecar:
1. Dumps the primary registry and each project’s `internal-*` and `app-*` databases from their configured `SQLD_SHARDS` via `GET /dump`,
   gzips each dump with SHA-256 verification, and writes `snapshots/<id>/db/<ns>.sql.gz`.
2. Stores the four Garage buckets under `snapshots/<id>/objects/<sha256>`. Each retained snapshot owns a complete set of objects. Unchanged payloads use server-side copies inside the backup bucket. Allow enough offsite capacity for all retained snapshots.
3. Encrypts `deploy/vps/.env` with AES-256-GCM (`env.enc`) using `BACKUP_ENCRYPTION_KEY`.
4. Writes `snapshots/<id>/manifest.json` and prunes snapshots beyond `BACKUP_RETENTION_COUNT`.

The registry dump omits browser tokens, login attempts and refresh credentials. Recovery revokes restored session families before the registry opens to traffic. People sign in again and issue replacement programmatic keys. Older v1 snapshots can contain credentials. Restrict access until they expire under your retention policy. Verification of their historical objects uses their recorded S3 ETag and size.

Manual operations:

```sh
# Trigger an immediate snapshot
docker compose -f deploy/vps/docker-compose.yml --profile backup run --rm backup backup

# List available snapshots
docker compose -f deploy/vps/docker-compose.yml --profile backup run --rm backup list

# Verify SHA-256 of databases, blobs, and AES-256-GCM decryption of env.enc
docker compose -f deploy/vps/docker-compose.yml --profile backup run --rm backup verify latest
```

### 2. Disaster Recovery / Migrating to a Bigger VPS

1. On the new VPS, clone the repo, copy `deploy/vps/.env` (or restore it from `env.enc` using `--env-out`),
   and start the base storage services:
   ```sh
   docker compose -f deploy/vps/docker-compose.yml up -d sqld garage caddy
   node deploy/vps/bootstrap.mjs --only-garage
   ```
2. Restore the latest verified snapshot (databases + all 4 S3 buckets):
   ```sh
   docker compose -f deploy/vps/docker-compose.yml --profile backup run --rm backup restore latest
   ```
   *(Optional: pass `--env-out /out/.env` with `-v "$(pwd)/deploy/vps:/out"` to recover `.env` from `env.enc`.)*
3. Start `edge-runtime`, verify `https://<PLATFORM_DOMAIN>`, and switch DNS to the new VPS IP.

### 3. Single-Site Open-Protocol Export / Import (`.tar.gz`)

Export any site (pages, drafts, media, and optional `app-<id>` SQLite dump — **zero host secrets**)
into a portable `.tar.gz` archive (`manifest.json` + `content/` + `media/` + `db/app.sql`):

```sh
# Export a site by subdomain or project UUID
docker compose -f deploy/vps/docker-compose.yml --profile backup run --rm \
  -v "$(pwd):/out" backup export-site my-site --out /out/my-site.tar.gz

# Import into another Mosetta VPS (targeting an existing project UUID)
docker compose -f deploy/vps/docker-compose.yml --profile backup run --rm \
  -v "$(pwd):/out" backup import-site /out/my-site.tar.gz --project-id <target-project-uuid>
```

> Persistent Docker volumes: `sqld_data` (SQLite), `garage_meta` & `garage_data` (S3 blobs),
> and `deploy/vps/.env` (`SECRETS_KEY` decrypts sealed project secrets). For second-level RPO on `sqld`,
> you can additionally enable `LIBSQL_BOTTOMLESS_*` S3 WAL replication in `docker-compose.yml`.

Public HTTP requests from MCP tools and server tiles use the `public-egress` sidecar.
Its dedicated Docker network listener defaults to port 9001 (`EDGE_EGRESS_PORT`). Native user-worker
network permissions allow only the sidecar hostname and port. It has a separate network namespace and shares no project service network. The listener forwards the capability RPC to its
fixed host path and resolves every external redirect separately. The outbound socket
uses the checked public IP and verifies TLS against the original hostname.

## Storage Garbage Collection & ClickHouse TTL Policies

Mosetta uses immutable versioned palette artifacts (`<pkg>@<ver>/*`), content-addressed source and
content blobs (`sources/blobs/*`, `blobs/*`), and shared dependencies (`deps/*`). Periodic
idempotent mark-and-sweep GC reclaims unreferenced objects while protecting:

- All published live revisions, prefabs, and the last **`K = 10`** published revisions per entity (rollback window)
- All active content and code drafts
- All system palettes (`@mosetta/*`) and the latest version of every palette
- All objects newer than **`grace-window = 24 hours`** and any project with an active or recent `project_io_operations` push/release

### Running GC manually or on a schedule

```sh
# Dry-run (default — 0 writes/deletes; reports exact object count and bytes)
mosetta operator gc --api https://api.<PLATFORM_DOMAIN>

# Apply deletions explicitly
mosetta operator gc --api https://api.<PLATFORM_DOMAIN> --apply
```

For automated daily cleanup on a VPS primary node, store `MOSETTA_API_ORIGIN` and
`MOSETTA_OPERATOR_TOKEN` in `/opt/mosetta/deploy/vps/.gc.env` (`chmod 600`) and install the
provided systemd timer (or invoke `deploy/vps/gc-cron.sh --apply` from `cron`):

```sh
sudo cp deploy/vps/systemd/mosetta-gc.service deploy/vps/systemd/mosetta-gc.timer /etc/systemd/system/
sudo chmod +x deploy/vps/gc-cron.sh
sudo systemctl daemon-reload
sudo systemctl enable --now mosetta-gc.timer
```

### ClickHouse Telemetry Retention (TTL)

Telemetry tables enforce automatic ClickHouse `TTL ... DELETE` policies on disk (configured in
`deploy/vps/.env` via `TELEMETRY_RETENTION_DAYS` and `TELEMETRY_ROLLUP_RETENTION_DAYS`):

| Table | Engine | Default TTL | Env override |
|---|---|---|---|
| `telemetry_events` | `MergeTree` (partitioned daily) | **14 days** (`ts`) | `TELEMETRY_RETENTION_DAYS` (min `1`) |
| `telemetry_symbolicated_stacks` | `ReplacingMergeTree(symbolicated_at)` | **14 days** (`symbolicated_at`) | `TELEMETRY_RETENTION_DAYS` (min `1`) |
| `telemetry_stage_rollups` | `AggregatingMergeTree` (partitioned monthly) | **90 days** (`bucket`) | `TELEMETRY_ROLLUP_RETENTION_DAYS` (min `7`) |

Temporary media upload tickets and expired `media_preview_leases` are also cleaned continuously by
`scheduleMediaMaintenance` every 120 seconds inside `edge-runtime`, and swept in full by `/v1/operator/gc`.


### ClickHouse on S3 and VPS migration

Use `docker-compose.clickhouse-s3.yml` alongside the source or release Compose file. In
`deploy/vps/.env` for a source checkout, or `/opt/mosetta/.env` for the default installer layout,
set `COMPOSE_FILE=docker-compose.yml:docker-compose.clickhouse-s3.yml`. If you already use extra
Compose files, append the S3 file to that list. Recent installers include it and the scripts.
For an older installer-based deployment, run the current `sh install.sh clickhouse-tools` to
download just those files. Keep `.env` private.

On a dedicated telemetry ClickHouse, the S3 configuration sets the MergeTree storage policy
`mosetta_s3`. It applies to `telemetry_events`, `telemetry_stage_rollups`, and
`telemetry_symbolicated_stacks`. Table metadata still lives in the `clickhouse_data` volume.
The cache in that volume has a 2 GiB limit by default. Change it with `CLICKHOUSE_CACHE_MAX_SIZE`
using a ClickHouse size such as `4Gi`. Metadata, logs, and temporary files use additional disk space.
Keep using the S3 Compose file and data path for the lifetime of an S3-backed volume.

Set the following values for a fresh ClickHouse volume:

```dotenv
CLICKHOUSE_S3_ENDPOINT=https://s3.eu-central-1.amazonaws.com
CLICKHOUSE_S3_REGION=eu-central-1
CLICKHOUSE_S3_BUCKET=example-telemetry-data
CLICKHOUSE_S3_PREFIX=live/vps-a
CLICKHOUSE_S3_ACCESS_KEY_ID=<data-access-key>
CLICKHOUSE_S3_SECRET_ACCESS_KEY=<data-secret-key>
CLICKHOUSE_CACHE_MAX_SIZE=2Gi
TELEMETRY_ROLLUP_RETENTION_DAYS=180
```

| Provider | Endpoint | Region |
|---|---|---|
| AWS S3 | `https://s3.<region>.amazonaws.com` | Bucket region, e.g. `eu-central-1` |
| Cloudflare R2 | `https://<account-id>.r2.cloudflarestorage.com` | `auto` |
| Garage v2 | `http://garage:3900` on the same Compose network, or a reachable private S3 endpoint | Garage's `s3_region`, `auto` in the supplied config |

Create the buckets and keys before starting ClickHouse. Grant its data key list, read, write,
and delete access to the data location. For Garage, grant read and write on the data bucket with
`garage bucket allow --read --write <bucket> --key <key>`. Use a separate data prefix for each
ClickHouse volume. When all the data S3 variables are unset, ClickHouse uses its standard local disk.

#### Native S3 backups

Backups can be enabled for either storage mode. Set the following values in the same `.env`:

```dotenv
CLICKHOUSE_BACKUP_S3_URL=https://s3.eu-central-1.amazonaws.com/example-telemetry-backups/source-vps
CLICKHOUSE_BACKUP_S3_REGION=eu-central-1
CLICKHOUSE_BACKUP_S3_ACCESS_KEY_ID=<backup-access-key>
CLICKHOUSE_BACKUP_S3_SECRET_ACCESS_KEY=<backup-secret-key>
```

Use a private bucket or prefix separate from the live data, reachable after the source VPS goes
offline. For example, with local Garage for live data, put backups on remote Garage, AWS S3, or R2.
Give the source backup key list, read, write, and delete permissions on the backup location.
Use a read-only key on the destination until it needs to write backups of its own.

From the directory with the Compose files, run `./clickhouse-backup.sh`. It prints the backup ID
after ClickHouse confirms success. The first run is a full backup. Later runs use the last
successful backup as `base_backup`. Run `./clickhouse-backup.sh --full` regularly to start a new
chain. Keep every base required by the restore points you retain. Apply bucket expiry only once
you can retire whole chains. After the container has been recreated with the backup configuration,
enable the daily timer on a Linux VPS:

```sh
sudo install -m 644 systemd/mosetta-clickhouse-backup.service \
  systemd/mosetta-clickhouse-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now mosetta-clickhouse-backup.timer
sudo journalctl -u mosetta-clickhouse-backup.service
```

The service assumes scripts are in `/opt/mosetta`. For another placement, use
`systemctl edit mosetta-clickhouse-backup.service` to clear and replace `ExecStart` with the
absolute path to `clickhouse-backup.sh`. Check the first scheduled run and keep the latest
successful backup ID with the installation's recovery records.

#### Move ClickHouse to a clean VPS

1. Prepare the destination with a fresh ClickHouse volume and the same database name and
   ClickHouse version as the source. Set `CLICKHOUSE_IMAGE` to a matching Alpine image tag or
   digest. Keep every `telemetry-ingest` writer stopped on the
   destination. When using the installer, leave telemetry disabled during setup. Configure
   `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD`, `TELEMETRY_INGEST_URL`, and `TELEMETRY_INGEST_SECRET`
   for cutover. Give the destination its own live S3 prefix (or leave live S3 unset for local
   storage) and access to the source backup URL. Keep the rollup retention setting on the
   destination at least as long as on the source.
2. Pause the source backup timer and let any running backup finish. Stop all source telemetry
   writers, including remote collectors, to allow their buffers to drain. Run
   `./clickhouse-backup.sh` on the source and save the resulting ID.
3. On the destination, run `./clickhouse-restore.sh <backup-id>`. It starts only ClickHouse
   and restores the database using the destination storage policy. The script requires an empty
   database. If a restore fails after creating tables, use a fresh destination volume and live
   S3 prefix for the next attempt.
4. Give the destination a writable backup location of its own. Apply that configuration with
   `docker compose up -d --no-deps --wait clickhouse`, then run `./clickhouse-backup.sh --full`
   and enable the destination timer. Start `telemetry-ingest` while keeping the producers
   paused. Check a known raw event and a historical rollup through MQL before forwarding
   telemetry traffic. Keep the original VPS and backup chain until verification is complete.

Use the same backup and restore procedure with a fresh volume to switch an existing local
installation to S3. Run the isolated Docker and Garage v2 test from a checkout with dependencies
installed using `./deploy/vps/clickhouse-s3.test.sh`. It checks local fallback, storage policy
and cache size, the incremental backup chain, and MQL results across a volume replacement.
