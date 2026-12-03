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
1. Dumps every `sqld` namespace (`default`, `internal-*`, `app-*`) consistently via `GET /dump`,
   gzips each dump with SHA-256 verification, and writes `snapshots/<id>/db/<ns>.sql.gz`.
2. Incrementally syncs all 4 Garage S3 buckets (`mosetta-projects`, `mosetta-code`,
   `mosetta-code-private`, `mosetta-cdn`) into `blobs/<bucket>/<key>`, skipping unchanged objects.
3. Encrypts `deploy/vps/.env` with AES-256-GCM (`env.enc`) using `BACKUP_ENCRYPTION_KEY`.
4. Writes `snapshots/<id>/manifest.json` and prunes snapshots beyond `BACKUP_RETENTION_COUNT`.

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
