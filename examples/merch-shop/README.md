# Mosetta Merch Shop — Flagship Open-Source Showcase

A complete, two-palette storefront built on the open Mosetta protocol. It demonstrates independent palette composition, cross-tile browser state sync, SQLite-backed Server Actions, automatic interactive palette showcase generation, static `--spa` builds, and `.tar.gz` site portability.

## 1. Two-Palette Architecture

This example splits storefront concerns into **two independent tile palettes**:

- **`shop-ui-kit/`** (`brand: "shop-ui"`, `type: "library"`, `version: "1.0.0"`) — pure reusable presentation tiles with zero store-specific backend coupling:
  - `shopHeader` — sticky storefront header with nav links (`/`, `/catalog`, `/checkout`) and a live cart count badge synced via `localStorage` + the `mosetta-merch-cart` window event.
  - `heroBanner` — configurable headline, eyebrow, subtitle, CTA link, and accent color.
  - `featureStrip` — three-column highlight strip (`Modular Tiles`, `Zero Lock-In`, `Instant Publishing`).
- **`merch-store/`** (`brand: "merch-store"`, `version: "1.0.0"`, `libraries: ["../shop-ui-kit"]`) — commerce tiles and site pages:
  - `main` — React root (`DefaultRootComponent` + `startAndMount`).
  - `catalog` — interactive product grid (tees, hoodies, stickers, desk mats) with category filter pills, search, configurable `productsJson`, and live cart sync.
  - `cartCheckout` — cart +/- controls, checkout form, SQLite Server Actions (`submitOrder` / `listOrders` via `DATABASE_TOKEN`), and a graceful client-only demo fallback when deployed as a static SPA without a backend.
  - `pages/` — `home` (`/`), `catalog` (`/catalog`), and `checkout` (`/checkout`) composing tiles from both `shop-ui` and `merch-store`.

## 2. Running Locally (`mosetta dev`)

Install dependencies once from the `examples/merch-shop/` workspace root and start the local Mosetta dev server:

```bash
cd examples/merch-shop
npm install
npm run dev
```

Or run directly inside `merch-store/`:

```bash
cd examples/merch-shop/merch-store
npx mosetta dev
```

`mosetta dev` serves SSR pages, bundles both `shop-ui` and `merch-store` tiles, and runs `cartCheckout.server.ts` against a local SQLite database so submitted orders persist immediately.

## 3. Building `shop-ui-kit` Showcase & Connecting by HTTPS URL

Every library palette automatically emits an interactive showcase page at `dist/public/index.html` alongside its tile host catalog `dist/public/modules.json`:

```bash
cd examples/merch-shop/shop-ui-kit
npm install
npx mosetta build
```

Host `shop-ui-kit/dist/public/` on any static host (GitHub Pages, Cloudflare Pages, S3/R2, Nginx) at e.g. `https://tiles.example.com/shop-ui/`:

- Open `https://tiles.example.com/shop-ui/` in a browser to preview `shopHeader`, `heroBanner`, and `featureStrip`, tweak their settings live, and click **Copy Palette URL**.
- Connect that hosted palette to any Mosetta site by URL in `mosetta.json` (`"tileHosts": { "shop-ui": "https://tiles.example.com/shop-ui/" }`) or via CLI flag (`mosetta build --tile-host shop-ui=https://tiles.example.com/shop-ui/`).

## 4. Static Client-Only SPA vs. Full SSR + SQLite on a Mosetta VPS

### Option A — Client-Only Static SPA (`mosetta build --spa`)

Zero server runtime required. Deploy `dist/public/` to any static CDN:

```bash
cd examples/merch-shop/merch-store
npx mosetta build --spa
```

- `dist/private/` is omitted completely.
- `dist/public/spa-config.json` (`mosetta-spa-v1`) lists `/`, `/catalog`, and `/checkout`.
- `dist/public/index.html` boots the client router and renders all tiles.
- `cartCheckout` automatically detects that no server action backend is reachable and switches to **Client-Only SPA Demo Mode**, recording order confirmations cleanly in `localStorage`.

### Option B — Full SSR + SQLite Server Actions (Mosetta VPS or Cloud)

Run a standard build to emit both `dist/public/` (client modules, SRI hashes, rendered HTML) and `dist/private/` (isolated `cartCheckout.server.ts` monolith):

```bash
cd examples/merch-shop/merch-store
npx mosetta build
```

Push the palette and site to your self-hosted Mosetta VPS (see `deploy/vps/`) or Mosetta Cloud. The host executes `cartCheckout.server.ts` inside an isolated runtime with a dedicated per-site SQLite database (`DATABASE_TOKEN`), persisting orders into `merch_orders`.

## 5. Open-Protocol `.tar.gz` Site Export & Import

Move a live site (pages, settings, media, and SQLite dump) between any Mosetta Cloud instance and self-hosted VPS using standard `mosetta-site-v1` `.tar.gz` archives:

```bash
# Export a site from one Mosetta host into a self-contained .tar.gz archive
mosetta export merch-store --out merch-store.mosetta-site.tar.gz

# Import the archive into another Mosetta host (e.g., your own VPS)
mosetta import merch-store.mosetta-site.tar.gz --site merch-store --cabinet https://platform.your-vps.example
```

Each archive contains `manifest.json` (`format: "mosetta-site-v1"` with per-file SHA-256 checksums), `content/`, `media/`, and optional `db/app.sql` — with zero host secrets.
