---
title: Build Preflight, Settings Migrations & Media Sync
shortTitle: Preflight, Upgrades & Sync
group: Getting Started
description: Strict preflight checks during mosetta build/dev, breaking-schema diff on mosetta push, declarative settings migrations, mass palette upgrades with batch rollback, and bidirectional media sync in mosetta content push/pull.
slug: preflight-upgrades-and-sync
order: 9
---

# Build Preflight, Settings Migrations & Media Sync

Shipping tile updates safely requires catching incompatible imports and schemas before release, upgrading existing pages predictably, and keeping local media references synchronized without silently exposing private files.

## 1. Strict Build & Push Preflight

Every `mosetta build` and `mosetta dev` run validates each tile before packaging:

- **Isolate-safe imports (hard fail):**
  - Client facets (`component`, `editor`, `script`) cannot import `node:*`, unshimmed Node built-ins, `cloudflare:*`, or `DurableObject`.
  - Server, SSR, and migrations facets cannot import `cloudflare:*`, `DurableObject`, `react-dom/client`, or non-isolate Node built-ins (`child_process`, `worker_threads`, `vm`, `net`, `tls`, `http2`, etc.).
- **Server action authorization (hard fail):** Every `@DiServerAction`, `@DiServerStreamAction`, and `@DiServerEndpoint` must declare an explicit `authorize()` method and valid handler.
- **Settings schema & `defaultSettings()` (hard fail):** Every tile exporting `settings` must have a valid Zod schema, and the value returned by `defaultSettings()` must pass `settings.safeParse(...)`.
- **Catalog bounds & bundle size warnings:** Exceeding the per-release catalog entry limit (`2350`) fails the build; oversized client (`> 250 KiB`), server (`> 1 MiB`), or total (`> 2 MiB`) bundles emit warnings without blocking local iteration.

### Breaking-schema diff on `mosetta push`

When publishing a new palette version, `mosetta push` compares each tile's settings schema against the highest previously released version in the catalog:

- **Non-breaking changes** (new optional fields, wider enums, description updates) pass automatically.
- **Breaking changes** (removed properties, narrowed types/enums, new required fields) require a passing migration chain declared in `migrations` — verified automatically by running the previous version's `defaultSettings()` through `migrations` and validating the result against the new schema.
- If a breaking change is intentional without an automatic migration, pass `--allow-breaking` explicitly.

## 2. Declarative Settings Migrations (`*.settings.ts`)

Declare versioned migration steps directly alongside your Zod schema in `*.settings.ts` using `defineMigrations` from `@mosetta/settings`. Keep migration functions pure and synchronous (no React, DOM, or I/O):

```ts title="tiles/hero/hero.settings.ts"
import { defineMigrations, settingsOf, z } from '@mosetta/settings';

export const settings = settingsOf<{ headline: string; ctaLabel: string }>()(
  z.object({
    headline: z.string().min(1),
    ctaLabel: z.string().default('Learn more'),
  }),
);

export const migrations = defineMigrations({
  '2.0.0': (prev) => ({
    headline: typeof prev.title === 'string' && prev.title ? prev.title : 'Welcome',
    ctaLabel: typeof prev.ctaLabel === 'string' ? prev.ctaLabel : 'Learn more',
  }),
});
```

When upgrading a block from version `fromVersion` to `toVersion`, Mosetta sorts declared semver keys and executes all steps satisfying `fromVersion < step <= toVersion` in order. During `mosetta build`, the migrations map is tree-shaken into a lightweight, zero-Zod `component.migrations.mjs` bundle that runs inside an isolated sandbox with no outbound network access.

## 3. Mass Palette Upgrades & Batch Rollback

When a new palette version is released, existing pages and prefabs remain pinned to their current versions until upgraded. You can plan, apply, and roll back upgrades across a site from three identical interfaces backed by the same planner:

- **Workbench UI:** Open **Tile palettes**, select a palette, and choose **Upgrade**.
- **CLI:**
  ```bash
  # Preview upgrade impact (read-only)
  mosetta upgrade plan --site my-site --palette @acme/ui --to 2.0.0

  # Apply safe upgrades as drafts (default)
  mosetta upgrade apply --site my-site --palette @acme/ui --to 2.0.0

  # Apply including field-loss warnings and publish immediately
  mosetta upgrade apply --site my-site --palette @acme/ui --to 2.0.0 --include-lossy --publish

  # Inspect recorded batches and roll back a batch safely
  mosetta upgrade batches --site my-site
  mosetta upgrade rollback --site my-site --batch <batchId>
  ```
- **MCP:** `plan_upgrade`, `apply_upgrade`, `list_upgrade_batches`, and `rollback_upgrade`.

### Traffic-light classification

Each affected page or prefab is classified before any write occurs:

- **Clean (green):** All blocks migrate cleanly and pass the target schema without losing populated fields. Selected by default.
- **Field-loss warning (yellow):** Migrated settings pass the target schema, but one or more populated fields from the old version will be dropped. Deselected by default and shown with an explicit field diff.
- **Blocked (red):** Migration threw an error, the result failed schema validation, a referenced tile was removed, or the entity is locked. Skipped during batch apply so the page stays untouched on its previous version.

### Safe batch rollback

Every `apply_upgrade` run persists an `Upgrade Batch` snapshot recording each upgraded entity's previous and new revision. Rolling back a batch:

- Restores untouched entities to their pre-upgrade revision.
- Detects newer manual edits (`modified since upgrade`) and skips them by default unless forced explicitly (`--force`).
- Leaves custom tile SQLite database schemas untouched (data migrations are outside automatic blueprint rollback).

## 4. Bidirectional Media Sync (`mosetta content push/pull`)

`mosetta content push` and `mosetta content pull` synchronize local `pages/`, `prefabs/`, and all referenced files under `media/`:

```bash
# Preview pages, prefabs, media uploads, rewritten links, and privacy status without writing
mosetta content push --site my-site --dry-run

# Push pages, prefabs, and referenced local media as private drafts
mosetta content push --site my-site

# Explicitly publish pages and private media assets together
mosetta content push --site my-site --publish --publish-media

# Pull live pages, prefabs, and referenced media into local pages/, prefabs/, and media/
mosetta content pull --site my-site --dry-run
mosetta content pull --site my-site
```

Key guarantees:

- **SHA-256 deduplication:** Identical images referenced by multiple pages and prefabs upload once, and repeated pushes or pulls reuse existing assets with the same SHA-256 digest without creating duplicates.
- **Private by default:** Uploaded media stays private. Running `mosetta content push --publish` fails closed if any published page references private media unless `--publish-media` is explicitly supplied.
- **Fail-closed conflict protection:** If a local file and a remote asset share the same filename with different SHA-256 digests, push or pull aborts with a clear diagnostic unless `--overwrite` is explicitly passed. Unreferenced local and remote media files are never deleted silently.
- **Clean link rewriting:** Local `/media/<rel>` paths are rewritten to canonical `/__mosetta__/media/resource/<id>/<inc>` references on push and back to `/media/<name>` on pull.
