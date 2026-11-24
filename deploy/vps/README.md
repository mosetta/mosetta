# Self-Hosted VPS Deployment

Run the full Mosetta platform on any Linux VPS (or single VM) with Docker Compose — zero
Cloudflare bindings, zero Durable Objects.

## Architecture

| Service | Image | Exposure | Purpose |
|---|---|---|---|
| `caddy` | `caddy:2-alpine` | Ports `80`, `443` | Automatic TLS, reverse proxy for apps + public S3 buckets |
| `edge-runtime` | `public.ecr.aws/supabase/edge-runtime:v1.79.5` | Internal (`9000`) | Runs `vpsMainWorker` and isolated per-site worker lines |
| `sqld` | `ghcr.io/tursodatabase/libsql-server:latest` | Internal (`8080`, `8081`) | Multi-tenant SQLite over Hrana HTTP (`/v2/pipeline`) |
| `garage` | `dxflrs/garage:v2.0.0` | Internal (`3900`, `3902`, `3903`) | Lightweight Rust S3 storage + static bucket web server |
| `builder` *(optional)* | `apps/builder/Dockerfile` | Internal (`8080`) | Cloud Forge container for custom tile palettes (`--profile builder`) |

## Prerequisites

- Docker 24+ and Docker Compose v2+
- Node 22+ (to build the VPS bundle and run `bootstrap.mjs`)
- DNS records pointing to your VPS IP:
  - `A` / `AAAA`: `<PLATFORM_DOMAIN>`, `platform.<PLATFORM_DOMAIN>`, `auth.<PLATFORM_DOMAIN>`,
    `api.<PLATFORM_DOMAIN>`, `code.<PLATFORM_DOMAIN>`, `cdn.<PLATFORM_DOMAIN>`, `s3.<PLATFORM_DOMAIN>`
  - Wildcard `A` / `AAAA`: `*.<PROJECTS_DOMAIN>`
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
   `Cache-Control: no-cache` for `modules.json`).
3. Enable CORS `PUT` on `S3_BUCKET_PROJECTS` for direct browser media uploads.
4. Set `S3_INTERNAL_ENDPOINT`, `S3_PUBLIC_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`,
   `S3_REGION`, `CODE_PUBLIC_ORIGIN`, and `CDN_PUBLIC_ORIGIN` in `deploy/vps/.env`.
5. Run `node deploy/vps/bootstrap.mjs --skip-garage`.

## Wildcard TLS for `*.<PROJECTS_DOMAIN>`

Let's Encrypt requires either DNS-01 or on-demand TLS for wildcard/dynamic subdomains:
- **Recommended:** build Caddy with your DNS provider module (e.g. `caddy-dns/cloudflare`,
  `caddy-dns/hetzner`, `caddy-dns/route53`) and configure `tls { dns ... }` in `deploy/vps/Caddyfile`.
- **Alternative:** enable Caddy's `on_demand_tls` with an `ask` endpoint verifying active project
  subdomains before issuing per-host certificates.

## Backups

Persistent state lives in Docker volumes:
- `sqld_data` — SQLite registry and per-project namespaces (`/var/lib/sqld`).
- `garage_meta` & `garage_data` — object storage metadata and content/code/media blobs.
- `deploy/vps/.env` — **critical** (`SECRETS_KEY` decrypts sealed project secrets; back it up in a
  password manager or secret vault).
