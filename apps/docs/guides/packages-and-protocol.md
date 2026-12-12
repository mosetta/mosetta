---
title: Packages, CLI & Protocol Reference
shortTitle: Protocol & CLI Reference
group: Reference
description: Tile anatomy, package.json palette manifests (exports & mosetta), .mosetta/publish.json, canonical IDs, variants & versioning, blueprint schema, all 20 CLI commands, glossary, and complete package catalog for the Mosetta open protocol.
slug: packages-and-protocol
order: 10
---

# Packages, CLI & Protocol Reference

Everything you need to navigate Mosetta's tile facets, `package.json` palette manifest (`exports` and `mosetta`), `.mosetta/publish.json`, versioning rules, blueprint format, command-line workflow, and open-source packages in one reference page.

## Tile facets

A tile is declared in `package.json#exports` (by convention under `tiles/<name>/<name>.<facet>.tsx`, or at any custom path via `mosetta:*` export conditions or a `"./*"` wildcard):

| Facet | File | What it provides |
|---|---|---|
| `component` | `card.component.tsx` | What visitors see (browser + SSR) |
| `settings` | `card.settings.ts` | Zod settings schema — read by the visual editor, showcase, and AI assistant |
| `editor` | `card.editor.tsx` | Optional custom settings form, live `variants`, and settings `upgrade(settings, from)` |
| `server` | `card.server.ts` | Optional server actions (`@DiServerAction`) and HTTP handlers (`@DiServerEndpoint`) executed in isolated action lines |
| `events` | `card.events.ts` | Optional typed telemetry event declarations |
| `styles` | `card.styles.css` | Scoped CSS (`m-<slug>-<hash>`) split automatically per tile |
| `icon` | `card.icon.svg` | Optional 24×24 SVG icon resolved beside the component file for the editor block picker |
| `script` | `main.script.tsx` | Browser entry of a page's root tile (paired with `loader.js`) |
| `ssr` | `main.ssr.tsx` | Root SSR renderer (auto-generated unless customized) |

Every compiled tile artifact and npm dependency is addressed by a deterministic canonical reference id (`@mosetta/core/naming` / `@mosetta/runtime/naming`):

| Entity | Canonical ID | Artifact Path (`public/` or `private/`) |
|---|---|---|
| Client tile facet (`component`, `editor`, `script`) | `<pkg>@<ver>/<tile>/<facet>` (e.g. `@mosetta/blog-kit@0.0.6/card/component`) | `public/@mosetta/blog-kit@0.0.6/card/card.component.js`, `card.component.json` |
| Tile styles | `<pkg>@<ver>/<tile>/styles` (or `<facet>`) | `public/@mosetta/blog-kit@0.0.6/card/card.styles.css` (or `card.editor.css`, `card.script.css`) |
| Server / SSR facet | `<pkg>@<ver>/<tile>/server` or `ssr` | `private/@mosetta/blog-kit@0.0.6/card/card.server.mjs`, `card.ssr.mjs`, `.json`, `.map` |
| Palette descriptor | `<pkg>@<ver>/__palette__/distribution` | `public/<pkg>@<ver>/distribution.json` |
| NPM dependency | `deps/<spec>@<ver>` (e.g. `deps/@mosetta/runtime@0.0.44`, `deps/react@19.2.0`, `deps/react@19.2.0/jsx-runtime`) | Root: `public/deps/<pkg>@<ver>/<pkgName>@<ver>.js` + `<pkgName>@<ver>.json` (`private/.../<pkgName>@<ver>.js.map`), e.g. `runtime@0.0.44.js`, `react@19.2.0.js`; subpath: `<subpath>.js` (`.mjs`/`.css`, `pkg/index` → `index.js`) |
| Blueprint tile ref | `<pkg>@<ver>/<tile>` (defaults to `component`, or full `<pkg>@<ver>/<tile>/<facet>`) | — |
| Blueprint prefab | `<pkg>@live/<name>/prefab` | `public/prefabs/<pkg>/<name>.json` |
| Draft override | `<pkg>:<draft>` or `<pkg>.<tile>:<draft>` | — |

Built tile facet files use `<tileBase>.<facet>.<ext>`, where `<tileBase>` is the last `/`-segment of `<tile>` (for example, `hero` → `hero.component.js`, nested `forms/button` → `button.component.js` and `button.styles.css`, and `card/styles` → `styles.styles.css`), so browser DevTools and Network views always show the tile name alongside the facet even without sourcemaps. Component styles emit as `<tileBase>.styles.css`, while `editor` and `script` styles emit as `<tileBase>.editor.css` and `<tileBase>.script.css`. Private outputs emit `<tileBase>.server.mjs`, `<tileBase>.ssr.mjs`, `<tileBase>.<facet>.json`, and sourcemaps (`<tileBase>.<facet>.(js|mjs).map`) under `private/`. Canonical logical module IDs (`<pkg>@<ver>/<tile>/<facet>`), blueprint refs (`<pkg>@<ver>/<tile>`), dependencies (`deps/<spec>@<ver>`), prefabs (`<pkg>@live/<name>/prefab`), drafts (`<pkg>:<draft>`), and auxiliary files (`distribution.json`, `loader.js`, `doc.md`, icons/assets) remain unchanged.

Root npm dependency artifacts follow the same readability convention: logical dependency IDs remain `deps/<pkg>@<ver>` (root) and `deps/<pkg>@<ver>/<subpath>` (subpath), while root dependency files emit at `deps/<pkg>@<ver>/<pkgName>@<ver>.js` (`<pkgName>@<ver>.json` and `private/deps/<pkg>@<ver>/<pkgName>@<ver>.js.map`), where `<pkgName>` is the unscoped package name without `@scope/` (for example, `deps/react@19.2.0/react@19.2.0.js` and `deps/@mosetta/runtime@0.0.44/runtime@0.0.44.js`). Subpath dependencies keep `deps/<pkg>@<ver>/<subpath>.js` (or `.mjs`/`.css`), so an explicit `import 'pkg/index'` or `import 'pkg/index.js'` maps cleanly to `deps/<pkg>@<ver>/index.js` (`index.json`, `private/deps/<pkg>@<ver>/index.js.map`) without colliding with the root artifact. The unified helpers in `@mosetta/core/naming` (re-exported via `@mosetta/runtime/naming`) — `depCdnPath`, `parseDepArtifactPath`, `canonicalDepSpecifier`, and `depAliasesOf` — share this rule across build, runtime, server, editor, and host adapters (root `deps/<pkg>@<ver>` aliases only `[id]` without `/index`, while subpath `deps/<pkg>@<ver>/<subpath>` aliases `<subpath>` ↔ `<subpath>.js`).

Artifacts are compiled by `esbuild` as passive CJS factories (`globalThis.__mosetta__[id] = [factory, deps]`) and indexed by a **three-tier catalog** inside each project's mirrored code store (`projects/<subdomain>/`), with SHA-384 integrity hashes so tiles from independent tile hosts resolve side by side without regenerating import maps:

- **`index.json` (`Cache-Control: no-cache`, minified):** Thin root table of contents listing each released palette's versions and metadata plus live prefabs, updated atomically via `If-Match` CAS as the final step of a release.
- **`<pkg>@<ver>/manifest.json` (`Cache-Control: public, max-age=31536000, immutable`, minified):** Immutable per-release graph containing that release's tile facet descriptors and transitive `deps/*` entries, stripped of heavy `settings` and `telemetryEvents` payloads so SSR isolates, the editor, and `<Mosaic>` load only the exact versions present on a page.
- **`deps/index.json` (`Cache-Control: no-cache`, minified):** Build- and publish-time registry of shared `deps/*` already uploaded to the project store (powering `mosetta build --released` and release planning so multiple palettes in one project deduplicate shared dependencies; never fetched by browsers or SSR).
- **`<pkg>@<ver>/<tile>/<tileBase>.component.json` (`immutable`):** Per-tile descriptor loaded lazily on demand by the visual editor, content validator, MCP tools, and telemetry for full `settings` JSON Schema and `telemetryEvents` declarations.

## Tile Palette Manifest (`package.json`)

Every tile palette or site project is a standard npm package declaring its tiles in `package.json#exports` and optional palette metadata in `package.json#mosetta` (no separate palette manifest file, no legacy host bindings or host URLs inside `package.json`):

```json title="package.json"
{
  "name": "@acme/ui",
  "version": "0.1.0",
  "exports": {
    ".": "./src/index.ts",
    "./card": "./tiles/card/card.component.tsx",
    "./post-list": {
      "mosetta:component": "./src/postList/view.tsx",
      "mosetta:editor": "./src/postList/inspector.tsx",
      "mosetta:server": "./src/postList/actions.ts",
      "mosetta:styles": "./src/postList/styles.css",
      "default": "./src/postList/view.tsx"
    },
    "./*": "./tiles/*/index.component.tsx"
  },
  "dependencies": {
    "@mosetta/react": "^0.0.44",
    "@mosetta/ui-kit-react": "^0.0.9"
  },
  "mosetta": {
    "title": "Acme UI",
    "description": "Buttons, cards, and forms in Acme's design system.",
    "icon": "./assets/icon.svg",
    "cover": "./assets/cover.svg",
    "excludeLibraries": []
  }
}
```

### `exports` discovery rules
- **Form 1 — Explicit entry (`"./card": "./tiles/card/card.component.tsx"` or `{ "default": "..." }`):** Resolves the primary facet from the filename suffix and auto-discovers adjacent facets in the same folder matching `<stem>.<facet>.(ts|tsx|mts|cts|js|mjs|jsx)` and `<stem>.styles.css`.
- **Form 2 — Conditional `mosetta:*` exports:** `{ "mosetta:component": "...", "mosetta:editor": "...", "mosetta:server": "...", "mosetta:script": "...", "mosetta:styles": "...", "mosetta:settings": "...", "mosetta:events": "...", "mosetta:ssr": "..." }` maps arbitrary file layouts explicitly without adjacent scanning.
- **Form 3 — Wildcard (`"./*"`):** Supports both string/`default` templates and conditional `mosetta:*` objects; explicit entries always take precedence.
- **Non-tile exports:** Entries such as `"."`, `"./types"`, or `"./utils"` are ignored as tiles unless they carry `mosetta:*` conditions or point to a primary facet filename. When `"."` is present, its value must remain a string.

### `package.json#mosetta` fields & library auto-discovery
- **Library auto-discovery:** The builder inspects `dependencies` (and root `devDependencies` during `mosetta dev`). Any dependency whose `package.json` contains a `"mosetta"` object is automatically included unless excluded via `mosetta.excludeLibraries`.
- **Supported `package.json#mosetta` fields:** `title`, `description`, `icon`, `cover`, `base`, `internal`, `permissions` (`<pkg>.<op>`), `service` (`{ grant }`), `workbench` (`assistant`, `transcribe`, `translate`, `tools`, `icon`), `telemetryEvents`, `excludeLibraries`, `assetExtensions`, `buildConfigWasm`, and `source`. Host URLs (`mosetta.org`, `mosetta.dev`, `mosetta.link`) and legacy fields (`brand`, `namespace`, `type`, `libraries`, `devLibraries`, `publish`, `id`, `tileHosts`, `devPages`) are forbidden in `package.json`.

### External publish configuration (`.mosetta/publish.json`, env & CLI flags)
- **Local config:** `mosetta login` and `mosetta link` store host targets in `.mosetta/publish.json` (git-ignored): `{ "targets": { "<name>": { "cabinet", "api", "authOrigins", "target", "project", "paletteId" } } }`.
- **File-free CI & precedence:** Platform publish commands (`mosetta push`, `mosetta push --draft`, `mosetta login`, `mosetta link`, and `mosetta build`'s auto-released lookup) work with zero `.mosetta/publish.json` on disk via `MOSETTA_*` environment variables (`MOSETTA_CABINET`, `MOSETTA_API`, `MOSETTA_TARGET`, `MOSETTA_PROJECT`, `MOSETTA_PALETTE_ID`, `MOSETTA_AUTH_ORIGINS`, `MOSETTA_TOKEN`) and CLI flags (`--cabinet`, `--api`, `--target-path`, `--project`, `--palette-id`, `--auth-origin`), following the precedence **CLI flags > `MOSETTA_*` env > `.mosetta/publish.json`**. (Direct S3 deployment via `mosetta deploy` does not use `.mosetta/publish.json` or `MOSETTA_*`; it reads store credentials from `--registry <file>` or `.mosetta/providers[.<target>].json`.)

## Versions, Variants & Upgrades

- **Immutable versions:** A palette's version comes from `package.json` (`X.Y.Z`). Released bytes at a version never change—`mosetta push` / `mosetta deploy` refuses modified bytes under an already-released version. Bump with `mosetta version patch|minor|major [--package <name>]` (accepts `@scope/pkg` or `pkg`; omit `--package` for the root package).
- **Build preflight & schema diff:** `mosetta build` and `mosetta dev` run a strict preflight gate verifying isolate-safe imports (no `node:*` in client facets, no `cloudflare:*` or non-isolate Node builtins in server/SSR/migrations facets), explicit `authorize()` on every `ServerAction` / `ServerEndpoint`, valid Zod settings schemas whose `defaultSettings()` pass `safeParse`, and catalog entry bounds. On release, `mosetta push` diffs every tile's settings schema against the previous released version and blocks breaking schema changes unless a passing migration chain is declared in `migrations` (or `--allow-breaking` is explicitly passed).
- **Declarative settings migrations (`migrations` in `*.settings.ts`):** Export `migrations = defineMigrations({ '2.0.0': (prev) => ... })` in pure `*.settings.ts` (no React or I/O). The builder emits a tree-shaken, zero-Zod `component.migrations.mjs` bundle executed identically in sandboxed server isolates, MCP tools, CLI, and Workbench mass upgrades.
- **Mass upgrade & batch rollback:** Upgrade pages and prefabs across a project via Workbench (`Tile palettes → Upgrade`), MCP (`plan_upgrade`, `apply_upgrade`, `list_upgrade_batches`, `rollback_upgrade`), or `mosetta upgrade <plan|apply|batches|rollback>`. Each entity is classified as clean (🟢), field-loss warning (🟡), or blocked (🔴); upgrades write drafts by default, record an `Upgrade Batch` snapshot, and support safe batch rollback without silently overwriting newer manual edits.
- **Live variants:** Declare live visual states in `<name>.editor.tsx` (`variants: [{ name, description?, settings, children? }]`) for Storybook-style preview inside the workbench.
- **Framework deduplication:** A page runs **one copy** of each `@mosetta/*` framework package (by default the highest version requested by any tile on the page), overridable via `settings.versions.shared` on the page root.

## Page blueprints

A page is a versioned JSON tree of tile references stored via an atomic `manifest.json` and immutable content-addressed `blobs/<sha256>.json`:

```json
{
  "id": "home",
  "pattern": "/",
  "ssr": true,
  "reference": "@acme/shop@0.0.1/main",
  "children": [
    {
      "id": "node-1",
      "reference": "@acme/shop@0.0.1/greeting",
      "settings": { "text": "Hello Mosaic" },
      "children": []
    }
  ]
}
```

## CLI commands (20 commands)

```bash
# Project creation & local development
mosetta init    [dir] [--template starter|blank|blog] [--ci github|gitlab|none] [--yes]
mosetta add     tile <name> [--server] [--no-settings] [--no-ui] [--no-styles]
mosetta dev     [--root <dir>] [--port <n>] [--open] [--write] [--no-typecheck]
mosetta doctor  [--root <dir>] [--target <name>] [--offline] [--json]

# Build, version, release & upgrades
mosetta build   [--root <dir>] [--out <dir>] [--no-typecheck] [--version <X.Y.Z> | --next-version] [--target <name>] [--released <url|file> | --standalone] [--tile-host <[key=]url>] [--spa] [--no-showcase]
mosetta version <patch|minor|major> [--package <name>]
mosetta push    [--target <name>] [--cabinet <origin>] [--api <origin>] [--target-path <path>] [--project <name>] [--palette-id <id>] [--auth-origin <origin>] [--no-build] [--allow-breaking] [--check] [--dry-run] [--json] [--draft [--channel <slug>] [--source <kind>] [--title <text>] [--url <https>] [--note <words>]]
mosetta upgrade <plan|apply|batches|rollback> [--site <name>] [--palette <pkg>] [--to <version>] [--batch <id>] [--publish] [--include-lossy] [--force] [--json]
mosetta deploy  [--registry <file> | --target <name>] [--content|--force-content|--content-only] [--dry-run]

# Authentication, sites, secrets, portability & AI
mosetta login   [--cabinet <origin>] [--api <origin>] [--target <name>] [--project <name>] [--target-path <path>] [--palette-id <id>] [--auth-origin <origin>] [--no-link] [--no-browser]
mosetta link    [--target <name>] [--cabinet <origin>] [--api <origin>] [--project <name>] [--target-path <path>] [--palette-id <id>] [--auth-origin <origin>]
mosetta logout  [--cabinet <origin> | --target <name>]
mosetta site    <create <name>|list> [--cabinet <origin>] [--target <name>] [--no-link]
mosetta secret  <put|list|remove> [NAME] [--local] [--site <name>] [--tile <name> | --scope <path>] [--setting]
mosetta content <push|pull> [--site <name>] [--target <name>] [--publish] [--publish-media] [--overwrite] [--dry-run]
mosetta export  <site> [--out <file.tar.gz>] [--cabinet <url>] [--target <name>] [--root <dir>]
mosetta import  <file.tar.gz> --site <site> [--cabinet <url>] [--target <name>] [--root <dir>]
mosetta mcp     [--cabinet <origin> | --target <name>] [--api <origin>]
mosetta ci      init <github|gitlab> [--branch <name>] [--pm pnpm|npm] [--overwrite]
mosetta eject   workbench [--overwrite]
```

- `mosetta build` emits `dist/public/` (browser passive factories, the three-tier catalog `index.json` + `<pkg>@<ver>/manifest.json` + `deps/index.json`, per-tile `<tileBase>.component.json` and CSS, auto-generated `index.html` tile showcase) and `dist/private/` (server actions, SSR renderers, and mirrored private `index.json` + `<pkg>@<ver>/manifest.json`).
- `mosetta build --spa` emits a static client-only SPA bundle (`index.html` + `spa-config.json`) loading tiles from any static CDN or S3 URL.
- `mosetta export` / `mosetta import` move complete sites as portable `mosetta-site-v2` `.tar.gz` archives between hosts.

## Glossary

| Word | Meaning |
|---|---|
| **tile** | A versioned unit of UI + settings + optional server code addressed by `<pkg>@<ver>/<tile>/<facet>` |
| **package / palette name** | Standard npm `package.json#name` owning a palette (e.g. `@mosetta/ui-kit-react`, `@acme/shop`, `@mosetta/docs`) |
| **tile palette** | A released set of tiles from one npm package (`package.json#exports` + `package.json#mosetta` + `<pkg>@<ver>/manifest.json`) |
| **tile host** | Any static server or bucket hosting a project's `dist/public/` code store (`projects/<subdomain>/` with `index.json`, `<pkg>@<ver>/manifest.json`, and shared `deps/`) |
| **blueprint** | A page stored as a revisioned JSON tree of tile nodes (`draft → published → archived`) |
| **factory** | The portable isolate runtime (Node.js dev, Deno Edge Runtime on VPS, or managed edge) combining blueprints and tiles into SSR HTML, previews, and actions |
| **mosaic** | The rendered experience assembled from a blueprint and its tiles |

## Open-source packages

### Protocol & Framework Core (Layer 2)

| Package | Role |
|---|---|
| `@mosetta/core` | Author SDK core: `AppError`, `Errors`, and shared blueprint/route/tile/style types (host internals live under `@mosetta/core/internal`) |
| `@mosetta/di` | Scoped dependency injection: contracts, tokens, block scopes |
| `@mosetta/runtime` | Browser runtime (internal host seam): passive factory loader (`globalThis.__mosetta__`), formula resolver, `ClientRouter` |
| `@mosetta/react` | React Author SDK: UI side definers, block hooks, `Link` (plus `@mosetta/react/editor` for `*.editor.tsx`, `@mosetta/react/server-action`, `@mosetta/react/start`) |
| `@mosetta/settings` | Zod settings schema helpers, bindable fields, schema checker without Zod |
| `@mosetta/build` | Portable `esbuild` build core (Node, CI, browser forge) + generative `@doc` scanner |
| `@mosetta/cli` | CLI (20 commands: `init`, `dev`, `build`, `push`, `upgrade`, `content`, `login`, `link`, `export`, `import`, `secret`, `site`, `mcp`, …) |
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
| `@mosetta/backup` | Full-instance encrypted S3 backup (`mosetta-backup-v2`) and portable site archives (`mosetta-site-v2`) |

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
