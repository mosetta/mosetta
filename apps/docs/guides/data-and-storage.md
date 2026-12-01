---
title: Data, Content & Storage (SQLite + Garage S3)
shortTitle: Data, SQLite & Garage S3
group: Architecture
description: How Mosetta splits relational data and immutable content across two clean SQLite planes and an S3-compatible object store (Garage v2, R2, or AWS S3) for effortless portability.
slug: data-and-storage
order: 6
---

# Data, Content & Storage: SQLite + Garage / S3

A core principle of Mosetta is that **your content and application data must never be locked into a proprietary database engine**. Whether you deploy to Cloudflare (D1 + R2), a single self-hosted Linux VPS (libSQL `sqld` + Garage v2), or local development (`mosetta dev`), every layer speaks the exact same portable ports.

@diagram ../../../packages/content/docs-assets/data-content-storage.jpg | Data, Content & Storage Planes | Physical separation between the Primary Registry SQL plane, Per-Site App SQLite databases (DATABASE_TOKEN), and S3/Garage v2 object storage for tiles, blueprints, and media.

## Two Physical SQL Planes (Strictly Separated)

Mosetta deliberately avoids mixing platform metadata with customer site tables in one shared database:

### 1. Primary Registry SQL (`sqld` / Cloudflare D1)

Stores the control-plane index for the entire installation:
- **Tenants & Projects:** Site slugs, team memberships, and RBAC permission scopes.
- **Custom Domains:** Verified hostnames (`docs.acme.com`) and TLS routing mappings.
- **Palette Releases & Active Pointers:** Which immutable versions of each tile palette are released, and which revision number is currently `live` for every page.

User-authored tile code **never** receives a handle to the Primary Registry database.

### 2. Per-Site App SQLite (`DATABASE_TOKEN`)

Every site gets its own isolated SQLite database—provisioned automatically and exposed inside tile server actions through `inject(DATABASE_TOKEN)`:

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

- **Zero cross-site leakage:** A bug or SQL query in Site A physically cannot read or alter a row in Site B.
- **D1-compatible API everywhere:** On Cloudflare Workers it binds directly to D1; on a self-hosted VPS it talks to `sqld` (libSQL); in `mosetta dev` it runs on local SQLite. Your tile code never changes a single line.

@callout tip | Batch queries, not N+1 loops | Because portable SQL runs over the network on hosted deployments, batch multi-statement writes with `db.batch([...])` and keep schemas lightweight with explicit indexes.

## Content & Asset Storage (Garage v2 / R2 / AWS S3)

Everything large, versioned, or immutable lives in standard **S3-compatible object storage**—Cloudflare R2 on Mosetta Cloud, or **Garage v2** (a lightweight, self-hosted Rust S3 engine) on a VPS:

| Prefix / Bucket Plane | What lives here | Mutability & Caching |
|---|---|---|
| **Tile Artifacts** | Compiled tile JS (`System.register`), scoped CSS, `settings.schema.json`, `doc` metadata | **Strictly immutable** once released; cached forever by CDN (`Cache-Control: immutable`) |
| **Page Blueprints & Drafts** | Page/prefab JSON trees, draft sequences, immutable published revisions (`rev 1, 2, 3…`) | Published revisions are immutable; rollback is an instant pointer flip |
| **Managed Media Pipeline** | User-uploaded images and videos (`png`, `jpeg`, `webp`, `avif`, `mp4`, `webm`) | Content-addressed keys served directly via CDN once published |

### How the 3-Stage Media Pipeline Stays Safe

Mosetta never allows untrusted uploads directly into a public CDN bucket:

```steps
### 1. Private Staged Upload
The editor or MCP client calls `media_upload_url` with file name, MIME type, size, and `sha256`. The host returns a short-lived signed `PUT` URL targeting private staging.

### 2. Byte Verification (`complete_media`)
After the `PUT`, the host verifies the actual stored bytes, magic header, and SHA-256 checksum, then records a stable private media reference visible only inside drafts.

### 3. Explicit Publication (`publish_media`)
With verified `content.publish` permission, the host streams the verified bytes to an immutable CDN key (`media/YYYY/MM/<stamp>-<slug>.<ext>`) and returns the public URL.
```

## Portable Site Archives (`export` & `import`)

Because every site's entire state consists of its **Blueprints + Media objects + Site SQLite snapshot**, moving a site between local dev, a self-hosted VPS, and Mosetta Cloud is a single archive command:

```tabs
=== Export from VPS or Cloud bash
npx mosetta export --site docs.acme.com --out docs-backup.tar.gz

=== Import into any Mosetta host bash
npx mosetta import docs-backup.tar.gz --target stage
```

On self-hosted VPS deployments, the same architecture powers automated encrypted S3 backups and one-command disaster recovery—with zero vendor lock-in.

```cards
- [Self-Hosting & Mosetta Cloud](/self-hosting-and-platform) | server | Deploy your own workerd + sqld + Garage v2 stack in one command, or let Mosetta Cloud run it for you.
- [Server Pipeline & Serverless](/server-pipeline) | zap | See how FactoryGate wires DATABASE_TOKEN and scoped secrets into Action Line isolates.
- [Quick Start](/quick-start) | rocket | Scaffold a local project and build your first SQLite-backed tile in 5 minutes.
```
