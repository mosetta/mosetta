---
title: How Mosetta Works — The Mental Model
description: Four simple concepts—Tiles, Palettes, Blueprints, and the Factory—that turn a website into a composable, versioned mosaic.
slug: how-it-works
order: 2
---

# How Mosetta Works: The Mental Model

Mosetta replaces the tangled layers of a traditional web stack with **four clean concepts**. Once you understand these four pieces, everything from visual editing to AI agents and self-hosting clicks into place.

```text
  [ Tile Palettes ]          [ Page Blueprints ]
  Versioned code             Drafts & immutable revisions
  (UI + Settings + Server)   (JSON tree of tile nodes)
           \                        /
            v                      v
      +----------------------------------+
      |        Mosetta Factory           |
      |  Edge SSR · Isolates · Cache     |
      |  Site SQLite · Secrets · /mcp    |
      +----------------------------------+
                       |
                       v
              [ Living Mosaic ]
     Fast HTML + per-tile JS/CSS + live actions
```

## 1. The Tile (self-contained unit of UI + backend)

A **tile** is a folder in a palette with clear, optional sides:

- `*.component.tsx` — the React component rendered on the page (SSR and browser).
- `*.settings.ts` — a typed Zod schema describing editable fields and translatable text bindings.
- `*.editor.tsx` — optional custom editor controls and live **variants** (like Storybook stories, running on the real runtime).
- `*.styles.css` — scoped styles automatically split so pages load CSS only for the tiles they use.
- `*.server.ts` — optional **server actions** that run inside isolated edge workers, execute during SSR for instant data, stream responses, and inject the site's `DATABASE_TOKEN` (SQLite) or scoped secrets.

Every published tile version is **immutable** and content-addressed. Shipping `acme-ui/pricing@2.0.0` can never silently break a page pinned to `1.4.0`.

```preview
tile: docs/demoCounter
title: Stateful Micro-Frontend Tile
caption: Interact with the counter below or tweak `initialCount`, `step`, and `unit` in **Live Props**. Each tile manages isolated client state without touching neighboring blocks.
props: {"title":"Autonomous Stateful Micro-Frontend","initialCount":3,"step":1,"unit":"revisions"}
```

## 2. Palettes and Service Palettes

Tiles are grouped and released as versioned **tile palettes** (defined by `mosetta.json`). A single page can freely mix tiles from multiple palettes while sharing one deduplicated copy of React and framework runtime packages.

```preview
tile: docs/demoMosaic
title: Decentralized Multi-Host Composition
caption: Click **Switch Billing tile** to see how a single page pins and upgrades tiles from independent CDN hosts side by side via `<MosaicProvider tileHosts={[...]} />`.
props: {"title":"One Page · Two Independent Tile Hosts","hostAUrl":"https://cdn.acme.dev/palettes/ui/","hostBUrl":"https://tiles.billing.internal/v2/","showReferences":true}
code: |
  import { Mosaic, MosaicProvider } from '@mosetta/react/mosaic';

  export function EmbeddedMosaic({ blueprint }) {
    return (
      <MosaicProvider
        tileHosts={[
          { brand: 'acme-ui', url: 'https://cdn.acme.dev/palettes/ui/' },
          { brand: 'billing', url: 'https://tiles.billing.internal/v2/' },
        ]}
      >
        <Mosaic blueprint={blueprint} />
      </MosaicProvider>
    );
  }
```

@callout tip | Generative docs next to code | Every interactive preview in this documentation is declared with a `@preview` directive inside `@doc` comments or guides and validated automatically by `pnpm run docs:check`.

Mosetta supports two delivery modes for a palette:

1. **Code Palette:** Both client UI and server actions are published as artifacts and executed inside your site's own runtime and isolated database.
2. **Service Palette (Palette-as-a-Service):** You connect a palette published by another site or vendor. The UI renders natively inside your page, while its server actions execute on the **publisher's host** behind an explicit permission agreement—using short-lived, scoped keys that you can pause or revoke immediately.

## 3. Pages, Drafts, and Immutable Revisions

In Mosetta, **a page is data, not a build artifact**:

- Every page is a tree of tile nodes (`{ id, reference, settings, children }`).
- Every edit—whether made by a person in the visual editor, an AI assistant in the studio, or an external agent over `/mcp`—writes to a **draft**, never to the live page.
- Drafts can be previewed via shareable links without requiring an account.
- **Publishing** snapshots a draft into the next immutable integer revision (`rev 1 → rev 2 → rev 3`). The live site switches immediately and refreshes edge cache by revision generation—**zero rebuilds, zero deploys**.
- **Rolling back** is simply promoting a previous archived revision back to live.
- **Multilingual sites** keep a single page tree for every locale, with per-locale translations attached to bindable fields so structure never drifts across languages.

## 4. The Factory (execution, isolation, and native MCP)

The **Factory** is the portable runtime that turns an incoming HTTP request into a rendered mosaic:

- **Site & preview lines:** Renders SSR HTML inside lightweight isolates and caches responses by `(tile generation, content generation)`. If a single tile fails, it degrades cleanly instead of taking down the whole page.
- **Action line:** Executes tile server actions with explicit `authorize()` checks, scoped secrets, and engine-isolated per-site SQLite (`DATABASE_TOKEN`, up to 10 GB per site).
- **Public API endpoints:** Alongside pages and reusable prefabs, sites can mount custom HTTP route handlers for webhooks, RSS feeds, and integrations.
- **Native MCP + OAuth 2.1:** Every Mosetta site exposes its own `/mcp` endpoint with OAuth 2.1 consent and role-based scopes—making the site first-class for both the built-in AI assistant and external agents like Claude.

Next: try both paths in [Quick Start](/quick-start), or explore how Mosetta compares to other tools in [How Mosetta Compares](/compare).
