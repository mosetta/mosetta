---
title: Packages, CLI & Protocol Reference
shortTitle: Protocol & CLI Reference
group: Reference
description: Tile anatomy, blueprint schema, CLI flags, glossary, and complete package catalog for the Mosetta open protocol.
slug: packages-and-protocol
order: 9
---

# Packages, CLI & Protocol Reference

Everything you need to navigate Mosetta's packages, tile sides, blueprint format, and command-line workflow in one reference page.

## Tile sides

A tile is a folder under `tiles/<name>/` whose files are its **sides** (`<name>.<side>.tsx`):

| Side | File | What it provides |
|---|---|---|
| `component` | `card.component.tsx` | What visitors see (browser + SSR) |
| `settings` | `card.settings.ts` | Zod settings schema — read by the visual editor, showcase, and AI assistant |
| `editor` | `card.editor.tsx` | Optional custom settings form and live variants in the visual editor |
| `server` | `card.server.ts` | Optional server actions executed in isolated `workerd` action lines |
| `styles` | `card.styles.css` | Scoped CSS split automatically per tile |
| `script` | `main.script.tsx` | Browser entry of a page's root tile |
| `ssr` | `main.ssr.tsx` | Root SSR renderer (auto-generated unless customized) |

Every compiled tile artifact is addressed by a deterministic reference id:

```text
_ns_<brand>_t_<side>_n_<name>_v_<version>
```

Artifacts are emitted as named `System.register` units alongside a `modules.json` descriptor so tiles from independent tile hosts resolve side by side without regenerating import maps.

## Page blueprints

A page is a versioned JSON tree of tile references (`pages/<name>/page.json` + immutable `versions/<n>.json`):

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

A palette declares its brand and library dependencies in `mosetta.json`:

```json
{
  "brand": "shop",
  "type": "library",
  "libraries": ["@mosetta/ui-kit-react"],
  "devLibraries": ["@mosetta/editor"]
}
```

## CLI commands

```bash
mosetta init   [dir] [--template starter|blank|blog] [--brand <name>] [--yes]
mosetta dev    [--root <dir>] [--port <n>] [--write] [--no-typecheck]
mosetta build  [--root <dir>] [--out <dir>] [--spa] [--tile-host <brand=url>] [--no-typecheck]
mosetta push   [--root <dir>] [--target <name>]
mosetta export --site <id|domain> [--out <file.tar.gz>]
mosetta import <file.tar.gz> [--site <id|domain>]
```

- `mosetta build` emits `dist/public/` (browser artifacts, `modules.json`, CSS, auto-generated `index.html` tile showcase) and `dist/private/` (server actions and SSR renderers).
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
| **factory** | The `workerd` runtime combining blueprints and tiles into SSR HTML, previews, and actions |
| **mosaic** | The rendered experience assembled from a blueprint and its tiles |

## Open-source packages

| Package | Role |
|---|---|
| `@mosetta/core` | Framework-agnostic models: tile references, blueprints, routing, error hierarchy |
| `@mosetta/di` | Scoped dependency injection: contracts, tokens, block scopes |
| `@mosetta/runtime` | Browser runtime: page boot, formula version resolver, tile loader |
| `@mosetta/react` | React binding: side definers, hooks, `<BlueprintNodeRenderer>`, `<MosaicProvider>` |
| `@mosetta/settings` | Zod settings schema helpers, bindable fields, editor field descriptors |
| `@mosetta/build` | Portable build core (Node, CI, browser forge) + generative `@doc` scanner |
| `@mosetta/cli` | CLI (`init`, `dev`, `build`, `push`, `export`, `import`) |
| `@mosetta/server` | `workerd` factory: gate, site lines, SSR renderer, dev worker |
| `@mosetta/router` | Route matching and line wiring glue |
| `@mosetta/server-action` | Typed server action tokens, authorization, client hooks, action lines |
| `@mosetta/stores` | S3/web store connectors, request signing, tile host resolution |
| `@mosetta/content` | Content domain: blueprints, revisions, validation, project memory |
| `@mosetta/editor` | Visual editor tile palette (picker, tree, inspector, isolated draft preview) |
| `@mosetta/ui` | Scoped UI primitives and theme tokens |
| `@mosetta/ui-kit-react` | Stock blocks: stack, columns, heading, text, button, card, table, image, dock |
| `@mosetta/blog-kit` | Blog blocks, article lists, RSS, and SEO helpers |
| `@mosetta/i18n-kit` | One-tree multilingual locale switcher and translation hooks |
| `@mosetta/tenancy` | Portable SQLite tenancy, roles, invitations, and resource ownership |
| `@mosetta/host-platform` | Portable multi-tenant host platform, provisioning, and preview authorities |
| `@mosetta/auth-service` | OIDC sign-in, consent UI, browser sessions, and OAuth 2.1 access passes |
| `@mosetta/media` | Private staged media uploads, digest checks, and explicit publication |
| `@mosetta/services` | Cross-site Service Palette handshake, grants, and invocation protocol |
| `@mosetta/mcp` | Native `/mcp` server and toolsets for pages, drafts, catalog, and memory |
