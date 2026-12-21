# Self-host mosetta on one VPS

Point the domain and its wildcard DNS record at the server. Allow TCP ports 80 and 443.
The source image includes a Node supervisor, a [Node host with managed workerd processes](./workerd/README.md), sqld and Caddy. Published tags can use an earlier runtime.

```sh
docker run -d --name mosetta --restart unless-stopped --stop-timeout 45 \
  -p 80:80 -p 443:443 -v mosetta_data:/data ghcr.io/mosetta/mosetta
docker logs mosetta
```

The installer runs the same image. Set `MOSETTA_ENV_FILE` to pass a private Docker env file.

```sh
curl -fsSL https://raw.githubusercontent.com/mosetta/mosetta/main/deploy/vps/install.sh | sh
```

## First sign-in

Use a trusted connection for setup. Before the server knows its domain the wizard uses HTTP.
For example, run `ssh -L 8088:127.0.0.1:80 user@your-vps` from your laptop and open
`http://127.0.0.1:8088/setup`. Enter the token printed in the container log, the domain
(without a scheme), owner email and a password of 12–256 characters. Wait for the ready
message and open `https://platform.example.com`. Caddy obtains certificates on demand.
The wizard closes after submission. Once configured, `/setup` returns 410.
Invite team members in the cabinet. A new member opens the invitation, sets a password,
then confirms the offered roles. No mail server is required.

```sh
docker exec -it mosetta mosetta-vps reset-password person@example.com
docker exec mosetta mosetta-vps status
docker exec mosetta mosetta-vps config
```

Reset reads a new password from the terminal or stdin and revokes existing sessions.
For OIDC, register `https://auth.example.com/callback/oidc` with the provider. Use the
issuer, client ID, client secret and the owner's exact subject (`sub`) in the wizard.
To switch an existing installation, first link each account with a trusted subject.
Then configure the provider and restart. Password login is disabled while OIDC is enabled.

```sh
docker exec mosetta mosetta-vps link-oidc person@example.com https://idp.example.com subject-id
# Put OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET in a private JSON object.
docker exec -i mosetta mosetta-vps configure < private-oidc.json
docker restart -t 45 mosetta
```

The CLI talks to a token-protected API on 127.0.0.1:9002. GET /status reports processes,
limits, sqldBytes, cacheBytes and diskFreeBytes. GET /config reads infrastructure settings.
POST /config accepts a JSON patch for OIDC, TLS, cache size, public origins,
builder and telemetry URLs. Changes take effect on restart. Environment variables take
precedence. Keep ports 8080–8082 and 9000–9004 private.
Remove any legacy `EGRESS_URL` override before upgrading. The supervisor rejects it to prevent silent policy changes.
`MOSETTA_TLS=off` serves HTTP behind a TLS-terminating ingress that preserves Host.
Browser origins still use HTTPS.

## Storage and recovery

By default, keep the entire volume. It holds the database, object tree and index, config,
secrets and certificates. Schedule your own volume snapshots. The single image has no
backup daemon. For passive S3 recovery, create five **distinct** buckets and provide a
private env file at first boot with `docker run --env-file /secure/mosetta.env ...`.
Replace the example bucket names with your own. Keep the master key and credentials off
the VPS as well. A fresh key can be generated with `openssl rand -hex 32`.

```ini
S3_ENDPOINT=https://s3.example.com
S3_REGION=us-east-1
S3_ACCESS_KEY_ID=<access-key>
S3_SECRET_ACCESS_KEY=<secret>
S3_BUCKET_PROJECTS=mosetta-projects
S3_BUCKET_CODE=mosetta-code
S3_BUCKET_CODE_PRIVATE=mosetta-code-private
S3_BUCKET_CDN=mosetta-cdn
S3_BUCKET_STATE=mosetta-state
MOSETTA_MASTER_KEY=<random-key-at-least-32-characters>
FS_CACHE_MAX_MB=512
```

Use a dedicated private state bucket per installation. Grant bucket listing, read, write
and delete access. Keep projects and private code private. Only the public code and CDN
buckets may be served by a CDN. Set `CODE_PUBLIC_ORIGIN` and `CDN_PUBLIC_ORIGIN` to its
HTTPS origins. Configure GET/HEAD CORS, ETag and cache headers there. Code pointers
are committed in SQL, then projected asynchronously to the same bucket keys. Allow for
propagation time. Every key has a one-second cooldown, including after failed writes.

With S3 alone, files are written through and the disk cache is bounded. The database and
installation settings still require local persistence. Adding a master key at first boot
enables authenticated encryption of config and secrets in `meta/state.enc`, continuous
sqld bottomless replication and metadata backups. The key protects the settings object.
Use bucket access controls and storage encryption for database and object data.

After a node failure, ensure the old primary is stopped. Wait 30 seconds for its lease
to expire, then run the same image with the same env file and an empty volume. The
supervisor recovers settings and keys, sqld restores namespaces on demand and files
are fetched from S3. Replication is asynchronous with a one-second batch interval.
Writes still in flight can be lost. Stores without atomic conditional creation log a
warning and use node identity and expiry checks. Guarantee a single writer externally
on those stores. Keep versioning or independent snapshots to recover accidental deletions.

## Scaling and upgrades

- A primary keeps its databases under `/data/sqld`. Defaults include 32 MiB replication
  logs, a 300-second checkpoint interval, 25% soft and 30% hard SQLite heap limits, and
  16–32 active namespaces on small machines. Override via `SQLD_MAX_LOG_SIZE`,
  `SQLD_CHECKPOINT_INTERVAL_S`, `SQLD_SOFT_HEAP_LIMIT_MB`, `SQLD_HARD_HEAP_LIMIT_MB`,
  `SQLD_MAX_ACTIVE_NAMESPACES`, `SQLD_MAX_CONCURRENT_CONNECTIONS`, `SQLD_MAX_CONCURRENT_REQUESTS`,
  `SQLD_MAX_RESPONSE_SIZE`, `SQLD_MAX_TOTAL_RESPONSE_SIZE` and `TOKIO_WORKER_THREADS`.
- On a private network, enable `SQLD_GRPC_LISTEN_ADDR` on the primary. Use the same S3
  recovery settings and `SQLD_PRIMARY_GRPC_URL=http://primary:5001` on the worker.
  Replicas never run bottomless or seed the registry. Restrict gRPC to trusted workers.
  Supply `SQLD_PRIMARY_URL` and `SQLD_ADMIN_URL` when using separate primary HTTP services.
- For an external database, set `SQLD_URL` to the Hrana base URL, plus `SQLD_AUTH_TOKEN`
  if needed. Configure `SQLD_ADMIN_URL` and `SQLD_NAMESPACE_URL` for namespace provisioning
  and routing. No local sqld runs. For ephemeral containers share S3, installation keys
  and configuration across nodes. Keep database backups with the database operator.
- Set `BUILDER_URL` to a separate trusted build broker for server-side palette builds.
  Only that broker needs a Docker socket. New palettes use the published author SDK
  shipped with the UI kit. `TELEMETRY_INGEST_URL` points to an optional external service.
- To upgrade, pull the image, stop the old container with `docker stop -t 45 mosetta`,
  remove the stopped container and repeat the original run command with the same volume
  and settings. Registry migrations and system seeds run during startup.

## Compose deployment for clusters

For the existing multi-container stack with Garage and optional Pocket ID use
`sh install.sh cluster`. The compose commands below apply to this stack.

The interactive installer generates all cryptographic secrets into `/opt/mosetta/.env`, optionally
enables the built-in **Pocket ID** OIDC server (`--profile idp`) and automated offsite S3 backups
(`--profile backup`), downloads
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
| `edge-runtime` | `ghcr.io/mosetta/runtime` or source build | Internal (`9000`) | Node host and managed workerd processes |
| `sqld` | `ghcr.io/tursodatabase/libsql-server:latest` | Internal (`8080`, `8081`) | Multi-tenant SQLite over Hrana HTTP (`/v2/pipeline`) |
| `garage` | `dxflrs/garage:v2.0.0` | Internal (`3900`, `3902`, `3903`) | Lightweight Rust S3 storage + static bucket web server |
| `pocket-id` *(optional)* | `ghcr.io/pocket-id/pocket-id:v1` | Internal (`1411`) | Built-in OIDC identity provider with Passkeys (`--profile idp`) |
| `backup` *(optional)* | `ghcr.io/mosetta/backup` | Internal | Automated offsite S3 backups & site export/import (`--profile backup`) |
| `builder` *(optional)* | `ghcr.io/mosetta/builder` | Internal (`8080`) | Cloud Forge container for custom tile palettes (`--profile builder`) |

To forward events, configure `TELEMETRY_INGEST_URL` and `TELEMETRY_INGEST_SECRET` in the host environment.
For the optional collector, see the [separate VPS installation](https://github.com/mosetta/telemetry/tree/main/deploy/vps).
Leave the URL and secret empty to disable delivery.

## Prerequisites (Building from Source)

- Docker 24+ and Docker Compose v2+
- Node 24 (to run `bootstrap.mjs`)
- DNS records pointing to your VPS IP:
  - `A` / `AAAA`: `<PLATFORM_DOMAIN>`, `platform.<PLATFORM_DOMAIN>`, `auth.<PLATFORM_DOMAIN>`,
    `api.<PLATFORM_DOMAIN>`, `code.<PLATFORM_DOMAIN>`, `cdn.<PLATFORM_DOMAIN>`, `s3.<PLATFORM_DOMAIN>`
  - Wildcard `A` / `AAAA`: `*.<PROJECTS_DOMAIN>` (plus `A` / `AAAA` or `CNAME` records for any custom site domains)
- An OIDC provider (Pocket ID, Authentik, Keycloak, Google, WorkOS, etc.) with callback URL
  `https://auth.<PLATFORM_DOMAIN>/callback/oidc`.

## Step-by-Step Deployment

### 1. Prepare the runtime build

The source Compose stack builds the `runtime` target from [the VPS Dockerfile](./single/Dockerfile). It starts Node 24 and a bounded pool of patched workerd processes. The service DNS name remains `edge-runtime`. The first native build needs several gigabytes and can take tens of minutes. See [build, tuning and rollback](./workerd/README.md). Build the runtime image after completing the environment setup below. Release and worker stacks require a matching runtime image tag.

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
5. Ensures the system `platform`, `template`, and `landing` projects exist. The public image seeds the
   portable editor from its package's `site-pages.json`. To include a separate system application
   in a source installation, set `MOSETTA_PLATFORM_APP_DIR` to its installed checkout before seeding.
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

For an existing two-node installation, the [compact deployment](compact.md) moves object serving,
telemetry and peer communication into Node, with a single authenticated build broker on the primary.
The [experimental embedded SQL profile](embedded-sql.md) also runs the database inside each
Node host with authenticated replication and a planned handoff procedure.
The standard deployment below continues to support external services. Select one cluster profile
and use the matching configuration on every node.

- **1 VPS (default):** `docker compose -f deploy/vps/docker-compose.yml up -d` — everything on one box (~500 MiB RAM).
- **2+ VPS (add compute & local read-replicas in minutes):**
  1. Connect your VPS nodes over a private mesh (e.g. WireGuard `10.10.0.1`, `10.10.0.2`, ... or private VPC).
  2. On the **Primary VPS**, set `CLUSTER_BIND_IP=10.10.0.1` and a random `NATS_AUTH_TOKEN` in `deploy/vps/.env`, then start with the cluster overlay:
     ```sh
     docker compose -f deploy/vps/docker-compose.yml -f deploy/vps/docker-compose.cluster.yml up -d
     ```
     This launches **NATS (WebSocket + JetStream)** for distributed rate limiting and instant cross-node cache invalidation, and exposes `sqld` gRPC (`:5001`), `sqld` admin (`:8081`), `garage` (`:3900`/`:3902`), and `nats` (`:8080`) strictly on `CLUSTER_BIND_IP`.
  3. On each **Worker VPS**, copy `deploy/vps/.env.worker.example` to `deploy/vps/.env.worker`, set `PRIMARY_HOST=10.10.0.1`, `WORKER_BIND_IP=10.10.0.2`, `VPS_NODE_ID=vps-worker-2`, plus the shared keys from Primary `.env`, and run:
     ```sh
     docker compose -f deploy/vps/docker-compose.worker.yml --env-file deploy/vps/.env.worker up -d
     ```
     Compute nodes run the Node host and a local sqld read replica. Tenant namespaces go to the
     primary with an explicit namespace header. Registry reads can use the replica. If builds are
     enabled in this profile, configure an authenticated private broker with `BUILDER_URL` and
     `MOSETTA_BUILDER_TOKEN`. Do not mount the Docker socket on a compute node.
  4. Register the worker in `deploy/vps/edge-upstreams.caddy` on the Primary VPS and reload Caddy with zero downtime:
     ```caddyfile
     to edge-runtime:9000 10.10.0.2:9000
     ```
     ```sh
     docker compose -f deploy/vps/docker-compose.yml exec caddy caddy reload --config /etc/caddy/Caddyfile
     ```
     Caddy actively probes `/__mosetta_vps_health__` every 5s and automatically removes unhealthy workers from rotation.
- **3+ VPS (storage HA):**
  - **Garage v2:** assign 3+ zones in `garage layout` with `replication_factor = 3` (survives any node outage for both reads and writes), or point `.env` to external S3/R2.
  - **Per-project SQLite sharding:** set `SQLD_SHARDS` to distribute `app-*`/`internal-*` tenant databases linearly across multiple `sqld` shard primaries (`HranaShardRouter`).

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

Public HTTP requests from MCP tools and server tiles share a [Node transport](../../packages/node-host/README.md).
It checks every DNS answer, pins the connection to an approved IP and retains the original hostname for TLS.
A redirect to a new origin drops credentials. Internal database, file and secret operations use scoped RPC.
There is no public network proxy listener. After a successful upgrade remove the retired public-egress
container using the previous Compose configuration. Keep the previous image and matching configuration
for [rollback](workerd/README.md).

## Storage Garbage Collection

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

Temporary media upload tickets and expired `media_preview_leases` are also cleaned continuously by
`scheduleMediaMaintenance` every 120 seconds inside `edge-runtime`, and swept in full by `/v1/operator/gc`.
