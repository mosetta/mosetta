---
title: Data, Content & Storage (SQLite + Garage S3)
shortTitle: Data, SQLite & Garage S3
group: Architecture
description: How Mosetta splits relational data and immutable content across two clean SQLite planes and an S3-compatible object store (Garage v2, R2, or AWS S3) for effortless portability.
slug: data-and-storage
order: 6
---

# Data, Content & Storage: SQLite + Garage / S3

A core principle of Mosetta is that **your content and application data must never be locked into a proprietary database engine**. Whether you deploy to a self-hosted Linux VPS (`sqld` + Garage v2), Mosetta Cloud (isolated SQLite + R2), or local development (`mosetta dev` with `node:sqlite`), every layer speaks the exact same portable ports.

@diagram ../../../packages/content/docs-assets/data-content-storage.jpg | Data, Content & Storage Planes | Physical separation between the Primary Registry SQL plane, Per-Site App SQLite databases (DATABASE_TOKEN), and S3/Garage v2 object storage for tiles, blueprints, and media.

## Two Physical SQL Planes (Strictly Separated)

Mosetta deliberately avoids mixing platform metadata with customer site tables in one shared database:

### 1. Primary Registry SQL (`sqld` / D1)

Stores the control-plane index for the entire installation:
- **Tenants & Projects:** Immutable project slugs (`subdomain`), team memberships, retirement tombstones, and RBAC permission scopes.
- **Custom Domains:** Verified hostnames (`docs.acme.com`) and TLS routing mappings.
- **Palette Releases & Active Pointers:** Which immutable versions of each tile palette are released, and which revision number is currently `live` for every page.

User-authored tile code **never** receives a handle to the Primary Registry database.

### 2. Per-Site App SQLite (`DATABASE_TOKEN`)

Every site gets its own physically isolated SQLite database—provisioned automatically and exposed inside tile server actions through `@DiInject(DATABASE_TOKEN)`:

```ts title="Querying the site's isolated SQLite database"
import { DiInject } from '@mosetta/di';
import { DATABASE_TOKEN } from '@mosetta/server-action/server';
import type { IDatabase } from '@mosetta/server-action/server';

// Inside your ServerAction subclass constructor:
// constructor(@DiInject(DATABASE_TOKEN) private readonly db: IDatabase) { super(); }
const { results } = await this.db
  .prepare('SELECT id, title, price_cents FROM products WHERE active = 1 ORDER BY id DESC LIMIT ?')
  .bind(20)
  .all();
```

| Method | Behavior |
|---|---|
| `prepare(sql).bind(...values)` | Parameterized `?` statement (`null`, numbers, strings, booleans as 1/0, `ArrayBuffer`) |
| `.first()` / `.first(col)` | First row as object (or one column); `null` if empty |
| `.all()` | `{ results, meta }` — all matching rows as objects |
| `.raw({ columnNames })` | Rows as arrays (optional column header row) |
| `.run()` | `{ meta }` (`changes`, `last_row_id`, `rows_read`, `rows_written`) |
| `batch([statements])` | Atomic multi-statement transaction; returns one result per statement |
| `exec(script)` | Unparameterized DDL script (e.g. `CREATE TABLE IF NOT EXISTS ...`) |

- **Zero cross-site leakage:** A bug or SQL query in Site A physically cannot read or alter a row in Site B.
- **One portable `IDatabase` client everywhere:** Locally (`mosetta dev`) it runs on `node:sqlite` stored under `.mosetta/database/`; on a self-hosted VPS it talks to `sqld` (libSQL); on Mosetta Cloud it binds to isolated per-site SQLite via `IDatabaseRpc`. Your tile code never changes a single line.

@callout tip | Batch queries, not N+1 loops | Because portable SQL runs over the network on hosted deployments, batch multi-statement writes with `db.batch([...])` and keep schemas lightweight with explicit indexes.

## Content & Asset Storage (Garage v2 / R2 / AWS S3)

Everything large, versioned, or immutable lives in standard **S3-compatible object storage**—**Garage v2** (a lightweight, self-hosted Rust S3 engine) on a VPS, AWS S3/MinIO, or R2 on Mosetta Cloud:

| Prefix / Bucket Plane | What lives here | Mutability & Caching |
|---|---|---|
| **Project Code Store (`projects/<subdomain>/`)** | Mirrored public/private prefix per project: `index.json` (`no-cache`), immutable `<pkg>@<ver>/manifest.json`, build-only `deps/index.json`, shared `deps/`, compiled tile JS (`esbuild` passive factories), scoped CSS, lazy `<tileBase>.component.json` (`settings` JSON Schema & `telemetryEvents`), drafts (`drafts/<pkg>/<draftId>/`), and `sources/<pkg>/` | Release artifacts and `<pkg>@<ver>/manifest.json` are **strictly immutable** (`Cache-Control: immutable`); root `index.json` and `deps/index.json` update atomically via `If-Match` CAS |
| **Atomic Manifest & Blobs** | `manifest.json` + content-addressed `blobs/<sha256>.json` for page/prefab blueprints and immutable revisions | Lock-free 3-step write (`PUT` blob → atomic SQL CAS → monotonic manifest sync); rollback is an instant pointer flip |
| **Managed Media Pipeline** | User-uploaded images and videos (`png`, `jpeg`, `webp`, `avif`, `mp4`, `webm`) | Content-addressed keys served directly via CDN once published |

### How the 3-Stage Media Pipeline Stays Safe

Mosetta never allows untrusted uploads directly into a public CDN bucket:

```steps
### 1. Private Staged Upload
The editor or MCP client calls `media_upload_url` with file name, MIME type, size, and `sha256`. The host returns a short-lived signed `PUT` URL targeting private staging.

### 2. Byte Verification (`complete_media`)
After the `PUT`, the host verifies the actual stored bytes, magic header, and SHA-256 checksum, then records a stable private media reference visible only inside drafts.

### 3. Explicit Publication (`publish_media`)
The host records a verified `content.publish` decision before writing the immutable CDN key (`media/YYYY/MM/<stamp>-<slug>.<ext>`) and returns the public URL.
```

Each project can reserve 1 GiB of saved and pending bytes and retain 64 upload tickets by default. Operators can configure `project_media_limits` per project. The maintenance task retries authorized publications, removes expired staging objects and frees reservations after successful cleanup.

## Portable Site Archives (`export` & `import`)

The `mosetta-site-v2` archive stores page and prefab revisions, drafts, content blobs, saved and published media, and the site's application database. The importer uses the destination project's registered storage, rebuilds media URLs, and rejects conflicting editor histories. Older `mosetta-site-v1` archives restore the files and application database they contain.

```tabs
=== Export from a host with site archives enabled bash
npx mosetta export docs.acme.com --out docs-backup.tar.gz

=== Import into a registered destination site bash
npx mosetta import docs-backup.tar.gz --site docs.acme.com --target stage
```

On self-hosted VPS deployments, the same architecture powers automated encrypted S3 backups (`mosetta-backup-v2`) and one-command disaster recovery—with zero vendor lock-in.

```cards
- [Self-Hosting & Mosetta Cloud](/self-hosting-and-platform) | server | Deploy your own Deno Edge Runtime + sqld + Garage v2 stack in one command, or let Mosetta Cloud run it for you.
- [Server Pipeline & Serverless](/server-pipeline) | zap | See how FactoryGate wires DATABASE_TOKEN and scoped secrets into Action Line isolates.
- [Quick Start](/quick-start) | rocket | Scaffold a local project and build your first SQLite-backed tile in 5 minutes.
```
