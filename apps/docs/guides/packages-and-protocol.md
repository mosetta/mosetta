---
title: Packages, CLI & Protocol Reference
shortTitle: Protocol & CLI Reference
group: Reference
description: Tile anatomy, mosetta.json manifest, variants & versioning, blueprint schema, all 18 CLI commands, glossary, and complete package catalog for the Mosetta open protocol.
slug: packages-and-protocol
order: 9
---

# Packages, CLI & Protocol Reference

Everything you need to navigate Mosetta's tile sides, `mosetta.json` manifest, versioning rules, blueprint format, command-line workflow, and open-source packages in one reference page.

## Tile sides

A tile is a folder under `tiles/<name>/` whose files are its **sides** (`<name>.<side>.tsx`):

| Side | File | What it provides |
|---|---|---|
| `component` | `card.component.tsx` | What visitors see (browser + SSR) |
| `settings` | `card.settings.ts` | Zod settings schema — read by the visual editor, showcase, and AI assistant |
| `editor` | `card.editor.tsx` | Optional custom settings form, live `variants`, and settings `upgrade(settings, from)` |
| `server` | `card.server.ts` | Optional server actions (`@DiServerAction`) and HTTP handlers (`@DiServerEndpoint`) executed in isolated action lines |
| `styles` | `card.styles.css` | Scoped CSS split automatically per tile |
| `icon` | `card.icon.svg` | Optional 24×24 SVG icon shown in the editor block picker |
| `script` | `main.script.tsx` | Browser entry of a page's root tile |
| `ssr` | `main.ssr.tsx` | Root SSR renderer (auto-generated unless customized) |

Every compiled tile artifact is addressed by a deterministic reference id:

```text
_ns_<brand>_t_<side>_n_<name>_v_<version>
```

Artifacts are compiled by `esbuild` as passive CJS factories (`globalThis.__mosetta__[id] = [factory, deps]`) alongside a `modules.json` descriptor with SHA-384 integrity hashes, so tiles from independent tile hosts resolve side by side without regenerating import maps.

## Tile Palette Manifest (`mosetta.json`)

Every tile palette or site project carries a `mosetta.json` at its root:

```json title="mosetta.json"
{
  "type": "library",
  "brand": "acme-ui",
  "title": "Acme UI",
  "description": "Buttons, cards, and forms in Acme's design system.",
  "icon": "./assets/icon.svg",
  "cover": "./assets/cover.svg",
  "libraries": ["@mosetta/ui-kit-react"],
  "devLibraries": ["@mosetta/editor"]
}
```

| Field | Purpose |
|---|---|
| `type` | `"library"` for a reusable tile palette, or omitted for a site project |
| `brand` | Immutable namespace owning this palette (`_ns_<brand>_t_...`) |
| `libraries` / `devLibraries` | Tile palettes bundled with the site (or dev-only palettes) |
| `title`, `description`, `icon`, `cover`, `source` | Metadata shown in the editor block picker and Tile Palettes tab |
| `assetExtensions` | Extra static asset extensions tiles may import |
| `internal` / `base` | `internal: true` hides tool palettes from picker; `base: true` prevents disconnecting a foundational palette |

## Versions, Variants & Upgrades

- **Immutable versions:** A palette's version comes from `package.json` (`X.Y.Z`). Released bytes at a version never change—`mosetta push` / `mosetta deploy` refuses modified bytes under an already-released version. Bump with `mosetta version patch|minor|major --package <brand>`.
- **Live variants & `upgrade()`:** Declare live visual states in `<name>.editor.tsx` (`variants: [{ name, description?, settings, children? }]`) for Storybook-style preview inside the workbench, and provide `upgrade(settings, from)` when a new tile version reshapes its settings.
- **Framework deduplication:** A page runs **one copy** of each `@mosetta/*` framework package (by default the highest version requested by any tile on the page), overridable via `settings.versions.shared` on the page root.

## Page blueprints

A page is a versioned JSON tree of tile references stored via an atomic `manifest.json` and immutable content-addressed `blobs/<sha256>.json`:

```json
{
  "id": "home",
  "pattern": "/",
  "ssr": true,
  "reference": "_ns_shop_t_component_n_main_v_0_0_1",
  "children": [
    {
      "id": "node-1",
      "reference": "_ns_shop_t_component_n_greeting_v_0_0_1",
      "settings": { "text": "Hello Mosaic" },
      "children": []
    }
  ]
}
```

## CLI commands (18 commands)

```bash
# Project creation & local development
mosetta init    [dir] [--template starter|blank|blog] [--brand <name>] [--ci] [--yes]
mosetta add     <palette>
mosetta dev     [--root <dir>] [--port <n>] [--open] [--write] [--no-typecheck]
mosetta doctor  [--root <dir>]

# Build, version & release
mosetta build   [--root <dir>] [--out <dir>] [--spa] [--standalone] [--tile-host <brand=url>] [--version <v>] [--no-showcase]
mosetta version <patch|minor|major> [--package <brand>]
mosetta push    [--root <dir>] [--target <name>] [--draft] [--check] [--dry-run] [--no-build] [--json]
mosetta deploy  [--root <dir>] [--dry-run]

# Authentication, sites, secrets, portability & AI
mosetta login   [--cabinet <url>]
mosetta logout
mosetta site    <list|create|domains|...>
mosetta secret  <put|list|remove> <NAME> [--site <site>] [--tile <name>] [--scope <path>] [--setting]
mosetta content <pull|push|...>
mosetta export  <site> [--out <file.tar.gz>]
mosetta import  <file.tar.gz> --site <site> [--target <name>]
mosetta mcp     [--site <site>]
mosetta ci      <init|...>
mosetta eject   [--out <dir>]
```

- `mosetta build` emits `dist/public/` (browser passive factories, `modules.json`, per-tile CSS, auto-generated `index.html` tile showcase) and `dist/private/` (server actions and SSR renderers).
- `mosetta build --spa` emits a static client-only SPA bundle (`index.html` + `spa-config.json`) loading tiles from any static CDN or S3 URL.
- `mosetta export` / `mosetta import` move complete sites as portable `mosetta-site-v1` `.tar.gz` archives between hosts.

## Glossary

| Word | Meaning |
|---|---|
| **tile** | A versioned unit of UI + settings + optional server code addressed by a full reference id |
| **tile brand** | Namespace owning a palette (`mosetta-ui`, `shop`, `docs`) |
| **tile palette** | A released set of tiles under one brand (`mosetta.json` + `modules.json`) |
| **tile host** | Any static server or bucket hosting a palette's `dist/public/` artifacts |
| **blueprint** | A page stored as a revisioned JSON tree of tile nodes (`draft → published → archived`) |
| **factory** | The portable isolate runtime (Node.js dev, Deno Edge Runtime on VPS, or managed edge) combining blueprints and tiles into SSR HTML, previews, and actions |
| **mosaic** | The rendered experience assembled from a blueprint and its tiles |

## Open-source packages

### Protocol & Framework Core (Layer 2)

| Package | Role |
|---|---|
| `@mosetta/core` | Framework-agnostic models: tile references, blueprints, routing, styler, theme, error hierarchy |
| `@mosetta/di` | Scoped dependency injection: contracts, tokens, block scopes |
| `@mosetta/runtime` | Browser runtime: passive factory loader (`globalThis.__mosetta__`), formula resolver, `ClientRouter` |
| `@mosetta/react` | React binding: side definers, hooks, `<BlueprintNodeRenderer>`, `<MosaicProvider>` |
| `@mosetta/settings` | Zod settings schema helpers, bindable fields, schema checker without Zod |
| `@mosetta/build` | Portable `esbuild` build core (Node, CI, browser forge) + generative `@doc` scanner |
| `@mosetta/cli` | CLI (18 commands: `init`, `dev`, `build`, `push`, `export`, `import`, `secret`, `site`, `mcp`, …) |
| `@mosetta/server` | Portable factory core: `FactoryGate`, site lines, SSR renderer, revision-keyed caching |
| `@mosetta/router` | Route matching and line wiring glue |
| `@mosetta/server-action` | Typed `ServerActionToken`, `authorize()`, `DATABASE_TOKEN`, `SECRETS_TOKEN`, streaming, `/mcp` bridge |
| `@mosetta/stores` | S3/web store connectors, SigV4 (`auto`), capability isolation |
| `@mosetta/content` | Content domain: atomic manifest & blobs, revisions, drafts, editing session, validation |
| `@mosetta/identity` | Permission-based authorization (`can`), delegation ceilings, OIDC/OAuth passes |
| `@mosetta/framework` | Meta-palette shipping the framework `updater` tile |

### Host Runtimes & Self-Hosted Infrastructure (Layer 1 & Adapters)

| Package | Role |
|---|---|
| `@mosetta/dev-runtime` | Pure Node.js 22+ local dev server with isolated worker threads & `node:sqlite` (zero Docker) |
| `@mosetta/workerd` | Thin Cloudflare / Workers isolate adapter behind portable ports |
| `@mosetta/vps` | Self-hosted VPS host (`supabase/edge-runtime`, Caddy custom domains, `sqld`, Garage v2) |
| `@mosetta/sqlite-http` | Portable SQLite / libSQL (`sqld` Hrana) & `node:sqlite` client + trigger-safe migrations |
| `@mosetta/s3-media` | Portable S3 media store with streaming SHA-256 and split internal/presign endpoints |
| `@mosetta/cluster-nats` | Zero-dependency WebSocket NATS client for multi-node VPS rate limiting & KV |
| `@mosetta/backup` | Full-instance encrypted S3 backup (`mosetta-backup-v1`) and portable site archives (`mosetta-site-v1`) |

### Platform Services, Editor, Palettes & Tooling (Layer 3)

| Package | Role |
|---|---|
| `@mosetta/editor` | Visual editor tile palette (picker, tree, inspector, isolated draft preview, embedded mode) |
| `@mosetta/tenancy` | Portable SQLite tenancy, roles, invitations, custom domains, and resource ownership |
| `@mosetta/host-platform` | Portable multi-tenant host platform, provisioning, and lock-free content persistence |
| `@mosetta/auth-service` | OIDC sign-in, consent UI, stateless SQL browser sessions, and OAuth 2.1 access passes |
| `@mosetta/media` | 3-stage managed media uploads (`issue` → `complete` → `publish`) |
| `@mosetta/services` | Cross-site Service Palette handshake, grants, and invocation protocol |
| `@mosetta/mcp` | Native `/mcp` server and toolsets for pages, drafts, catalog, media, and memory |
| `@mosetta/telemetry` | End-to-end `UUIDv7` tracing, HMAC ingest tokens, ClickHouse SQL builder, browser batching |
| `@mosetta/browser-forge` | In-browser tile palette builder (`esbuild-wasm` + sandboxed `iframe` schema evaluation) |
| `@mosetta/ui` | Scoped UI primitives, composer, and theme tokens |
| `@mosetta/ui-kit-react` | Stock UI palette: stack, columns, heading, text, button, card, table, image, dock, theme |
| `@mosetta/blog-kit` | Blog palette: article lists, categories, slider, script, SEO helpers |
| `@mosetta/i18n-kit` | One-tree multilingual locale switcher and translation hooks |
| `@mosetta/scaffold` & `create-mosetta` | Project scaffolding templates (`npm create mosetta@latest`) |
| `@mosetta/tar`, `@mosetta/github`, `@mosetta/models`, `@mosetta/web-scout` | Reusable standalone libraries (POSIX tar, GitHub App client, multi-provider LLM client, web page extractor) |
