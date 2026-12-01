---
title: Frontend Architecture, Render Tree & Routing
shortTitle: Frontend & Render Tree
group: Architecture
description: How a JSON page blueprint compiles into a live React tree with isolated DI scopes, memoized tile boundaries, formula-based SystemJS loading, and pattern routing.
slug: frontend-architecture
order: 4
---

# Frontend Architecture, Render Tree & Routing

Unlike traditional single-bundle React apps, Mosetta separates **page structure** (lightweight, versioned JSON blueprints) from **tile code** (immutable, independently built micro-bundles). Understanding how the browser and SSR hydrate that tree makes custom tiles, slots, and multi-host embedding completely predictable.

## From Blueprint JSON to React Tree

Every page in Mosetta is stored as a tree of `TPageNode` objects. Each node carries four things: a stable `id`, a versioned tile `reference` (`_ns_<brand>_t_component_n_<name>_v_<version>`), its validated `settings`, and an optional list of `children` (which may also belong to named slots).

@diagram ../../../packages/react/docs-assets/frontend-render-tree.jpg | Frontend Rendering Tree | How PageManager, BlueprintNodeRenderer, isolated DI BlockScopes, and useChildren slots assemble a live React page without full-tree re-renders.

The runtime walks this tree through four focused layers:

1. **Page Blueprint JSON:** Fetched once during SSR (or on client navigation via `PageManager`). Contains only data and references—never compiled code.
2. **PageManager & Formula Loader:** Scans the references present on the active page and computes deterministic CDN URLs for each tile's JS and scoped CSS. Modules load in parallel via `System.register`, sharing a single deduplicated instance of `react`, `react-dom`, and `@mosetta/react`.
3. **BlueprintNodeRenderer (Memoized Boundary):** Wraps every node in a `React.memo` boundary keyed by node identity and settings revision. Updating one tile's local state—or editing one block in the visual editor—never forces sibling tiles to re-render.
4. **BlockScope DI & `useChildren` Slots:** Each node receives an isolated dependency-injection container (`BlockScope`) providing `useSettings()`, `useStyler()`, `useRoute()`, and `useServerAction()`. Container tiles project nested children cleanly via `useChildren({ max, slots })`.

@callout why | Zero bundle bloat by construction | A site can install 200 tiles across 10 palettes, yet a landing page that uses 6 tiles downloads JavaScript and CSS for **only those 6 tiles**.

## Tiles, Palettes & Pattern Routing

A **palette** is a versioned collection of tiles built together from one `mosetta.json` manifest. Palettes can live on the same host, on separate CDN origins, or in local development simultaneously.

@diagram ../../../packages/router/docs-assets/tile-palette-router.jpg | Tiles, Palettes & Router | How URL patterns match routes, pin immutable tile versions across multiple hosts, and load tile code on demand via System.register.

### How URL matching works

The router (`@mosetta/core/routing`) evaluates every page's `pattern` deterministically by specificity rather than registration order:

| Pattern | Example match | Extracted params | Priority |
|---|---|---|---|
| `/pricing` | `/pricing` | `{}` | Highest (literal segments) |
| `/blog/{slug}` | `/blog/hello-world` | `{ slug: "hello-world" }` | Named parameter |
| `/docs/{...path}` | `/docs/core/routing` | `{ path: ["core", "routing"] }` | Wildcard rest segment |

When a visitor clicks `<Link href="/blog/hello-world">`, the client router matches the target blueprint, preloads only the tiles missing from the browser's `System.register` cache, and swaps the tree smoothly—while preserving shared theme and navigation state.

### Decentralized Multi-Host Composition

Because every tile reference encodes its namespace (`brand`) and exact version, a single React application or Mosetta page can compose tiles from multiple independent tile hosts using `<MosaicProvider>`:

```preview
tile: docs/demoMosaic
title: Live Multi-Host Tile Composition
caption: Click **Switch Billing tile** to watch a single page upgrade one tile from an independent host without rebuilding neighboring blocks.
props: {"title":"One Page · Two Independent Tile Hosts","hostAUrl":"https://cdn.acme.dev/palettes/ui/","hostBUrl":"https://tiles.billing.internal/v2/","showReferences":true}
code: |
  import { Mosaic, MosaicProvider } from '@mosetta/react/mosaic';

  export function EmbeddedMosaic({ blueprint }) {
    return (
      <MosaicProvider
        tileHosts={[
          { origin: 'https://cdn.acme.dev/palettes/ui/' },
          { origin: 'https://tiles.billing.internal/v2/', brands: ['billing'] },
        ]}
      >
        <Mosaic blueprint={blueprint} />
      </MosaicProvider>
    );
  }
```

## Slot Composition & Scoped Styling

Container tiles never assume what children will be placed inside them. Instead, they declare capacity and optional named slots with `useChildren()`:

```tsx title="tiles/splitPanel/splitPanel.component.tsx"
import { defineComponentSide, useChildren, useStyler } from '@mosetta/react';

export default defineComponentSide({
  Component() {
    const styler = useStyler();
    const header = useChildren({ slot: 'header', max: 1 });
    const body = useChildren({ max: 'many' });
    return (
      <section {...styler.part('root')} className="split-panel">
        <div {...styler.part('header')}>{header}</div>
        <div {...styler.part('body')}>{body}</div>
      </section>
    );
  },
});
```

Every tile's `.styles.css` is emitted alongside its JS artifact and injected only when that tile is mounted. Design tokens (`--theme-bg`, `--theme-text`, `--theme-accent`, etc.) flow down from the page's theme tile, while per-instance overrides compile through `@mosetta/core/styler` without global CSS collisions.

```cards
- [Server Pipeline & Serverless](/server-pipeline) | zap | Follow a request across workerd isolates, FactoryGate, SSR caching, and zero-trust Server Actions.
- [Data, SQLite & Garage S3](/data-and-storage) | database | Explore how registry SQL, per-site SQLite, and S3/Garage object storage stay portable.
- [@mosetta/react Reference](/react) | code | Inspect hooks (`useSettings`, `useChildren`, `useServerAction`) generated directly from source comments.
```
