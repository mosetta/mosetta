<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/mosetta-banner-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/mosetta-banner-light.svg" />
  <img alt="Mosetta — Open protocol for granular, integration-ready micro-frontends" src=".github/assets/mosetta-banner-dark.svg" width="100%" />
</picture>

<br />
<br />

[![CI](https://github.com/mosetta/mosetta/actions/workflows/tests.yml/badge.svg)](https://github.com/mosetta/mosetta/actions/workflows/tests.yml)
[![Quality Dashboard](https://img.shields.io/badge/quality-dashboard-10b981)](https://mosetta.github.io/mosetta/quality/)
[![npm create-mosetta](https://img.shields.io/npm/v/create-mosetta?label=create-mosetta&color=4f46e5)](https://www.npmjs.com/package/create-mosetta)
[![Release](https://img.shields.io/github/v/release/mosetta/mosetta?color=0d9488)](https://github.com/mosetta/mosetta/releases)
[![GHCR](https://img.shields.io/badge/ghcr.io-5%20multi--arch%20images-7c3aed)](https://github.com/orgs/mosetta/packages)
[![License: MIT](https://img.shields.io/badge/license-MIT-f59e0b.svg)](LICENSE)

<h3>Ship frontends as independent, versioned <em>tiles</em> — not fragile monoliths.</h3>

<p>
  <a href="#try-it-in-30-seconds"><strong>Quickstart</strong></a> ·
  <a href="#see-it-in-code"><strong>Examples</strong></a> ·
  <a href="#why-a-mosaic-beats-a-monolith"><strong>Why Mosaic</strong></a> ·
  <a href="#self-hosting--deployment"><strong>Self-Hosting</strong></a> ·
  <a href="https://github.com/mosetta/docs/blob/main/guides/why-mosetta.md"><strong>Docs</strong></a> ·
  <a href="https://mosetta.github.io/mosetta/quality/"><strong>Quality Dashboard</strong></a> ·
  <a href="examples/merch-shop/README.md"><strong>Live Storefront Demo</strong></a>
</p>

</div>

---

**Mosetta** is an open protocol and runtime for assembling live web experiences out of **granular, self-contained micro-frontends called tiles**.

A developer writes React + TypeScript tiles once and drops the built **tile palette** onto any static CDN or S3 bucket. Teams and AI agents compose pages visually out of tiles from **any number of independent hosts** — and publish immutable page revisions in milliseconds with **zero rebuilds, zero deploys, and zero vendor lock-in**.

> **Status: pre-1.0 (MIT).** Works end to end today — local dev server, visual editor, edge SSR, isolated SQLite server actions, `<MosaicProvider>` embedding, and one-command VPS self-hosting.

---

## Try it in 30 seconds

<table>
<tr>
<td width="50%" valign="top">

### Local tile project (Node 22+)

Scaffold a site with the visual editor and live `workerd` SSR dev server:

```sh
npm create mosetta@latest my-site
cd my-site
npm install
npx mosetta dev
```

</td>
<td width="50%" valign="top">

### Self-hosted VPS (Docker only)

Launch the full multi-tenant platform (Cabinet + Visual Editor + Edge SSR + SQLite + Caddy HTTPS):

```sh
curl -fsSL https://raw.githubusercontent.com/mosetta/mosetta/main/deploy/vps/install.sh | sh
```

</td>
</tr>
</table>

Want a full multi-palette example with an isolated UI kit, SQLite cart actions, auto-generated showcase, and `--spa` static mode? Check out [`examples/merch-shop/`](examples/merch-shop/README.md).

---

## See it in code

### 1. One tile = UI + Zod settings + scoped CSS (+ optional backend)

Every tile declares its typed settings schema once. Mosetta automatically generates its visual editor form, validates props at runtime, splits its CSS per page, and renders it identically on the server (SSR) and in the browser.

```ts
// tiles/heroCard/heroCard.settings.ts
import { bindable, settingsOf, z } from '@mosetta/settings';

export const settings = settingsOf<{ headline: string; ctaLabel: string; accent: 'indigo' | 'teal' }>()(
  z.object({
    headline: bindable(z.string().min(1).describe('Main card headline')),
    ctaLabel: bindable(z.string().default('Get started')),
    accent: z.enum(['indigo', 'teal']).default('indigo'),
  }),
);
```

```tsx
// tiles/heroCard/heroCard.component.tsx
import { defineComponentSide, useChildren, useSettings } from '@mosetta/react';
import type { IHeroCardSettings } from './heroCardCommon';

export default defineComponentSide<IHeroCardSettings>({
  Component() {
    const { headline, ctaLabel, accent } = useSettings<IHeroCardSettings>();
    return (
      <section data-accent={accent}>
        <h2>{headline}</h2>
        <div>{useChildren({ max: 'many' })}</div>
        <button type="button">{ctaLabel}</button>
      </section>
    );
  },
  defaultSettings: () => ({ headline: 'Build with tiles', ctaLabel: 'Explore', accent: 'indigo' }),
});
```

Need data persistence? Drop a `heroCard.server.ts` file right next to the component — Mosetta executes its typed server actions inside isolated `workerd` action lines with per-site SQLite (`DATABASE_TOKEN`), scoped secrets, and seamless SSR data hydration.

---

### 2. Embed tiles from independent hosts into any React or Next.js app

Tiles aren't trapped inside Mosetta pages. Mount a live mosaic anywhere in your existing React, Vite, or Next.js app — pulling versioned tiles from multiple independent CDNs side by side with zero import-map maintenance:

```tsx
import { Mosaic, MosaicProvider } from '@mosetta/react/mosaic';

export function ProductPromo({ blueprint }) {
  return (
    <MosaicProvider
      tileHosts={[
        'https://cdn.acme.dev/palettes/ui/',
        'https://tiles.billing.internal/v2/',
      ]}
    >
      <Mosaic blueprint={blueprint} />
    </MosaicProvider>
  );
}
```

Different versions of the same tile (`@acme/ui@1.0.0/heroCard/component` and `@acme/ui@2.0.0/heroCard/component`) coexist cleanly on the exact same page — upgrades never break live pages behind your back.

---

## Why a Mosaic Beats a Monolith

| | Traditional monolith / AI builder | Mosetta mosaic |
|---|---|---|
| **Granularity** | One coupled app bundle — any edit touches shared code | **Tile-level micro-frontends** — UI, Zod schema, CSS, and server actions travel together |
| **Content vs. Code** | Copy or layout changes wait on PRs & CI redeploys (or drift in a separate CMS) | **Pages are revisioned JSON blueprints** — publish or roll back in milliseconds with zero rebuilds |
| **AI & Agents** | Prompts rewrite source files across the repo with high blast radius | **Built-in `/mcp` (OAuth 2.1)** edits typed tiles inside isolated drafts — never touching live traffic |
| **Infrastructure** | Closed SaaS black box or 7 stitched vendors | **Open MIT protocol** — `workerd` + S3-compatible storage + SQLite, portable via `mosetta export` |

---

## Self-Hosting & Deployment

Mosetta keeps application code 100% portable across runtimes and hosting environments:

| Mode | Command / Guide | Best for |
|---|---|---|
| **Local dev server** | `npx mosetta dev` in the [Playground](https://github.com/mosetta/playground) | Instant ~15 ms tile rebuilds + visual editor on `workerd`, zero Docker |
| **Static SPA / CDN** | `npx mosetta build --spa` | Static hosting loading tiles from any CDN or S3 URL |
| **Full local platform** | `pnpm dev:platform` ([`deploy/local/`](deploy/local/)) | Complete local multi-tenant stack (`edge-runtime` + `sqld` + `Garage` + `Caddy`) |
| **Self-hosted Linux VPS** | [`deploy/vps/`](deploy/vps/README.md) | One-command production stack with prebuilt GHCR images, automatic HTTPS, custom domains, passkey OIDC, and encrypted S3 backups |

---

## Documentation

Run `pnpm docs:export` to collect the API reference from `@doc` comments in the packages and installed kits. The [documentation site](https://github.com/mosetta/docs) combines this snapshot with its guides and live tile previews.

| Guide | What you'll learn |
|---|---|
| [Why Mosetta — Mosaic Over Monolith](https://github.com/mosetta/docs/blob/main/guides/why-mosetta.md) | Why Day-2 monoliths slow teams down and how autonomous tiles solve it |
| [How Mosetta Works](https://github.com/mosetta/docs/blob/main/guides/how-it-works.md) | The 4-piece mental model: Tiles, Palettes, Blueprints, and the Factory |
| [Quick Start](https://github.com/mosetta/docs/blob/main/guides/quick-start.md) | Build and ship your first full-stack React + SQLite tile |
| [How Mosetta Compares](https://github.com/mosetta/docs/blob/main/guides/compare.md) | Honest trade-offs vs. AI builders, visual CMS, Module Federation, and Next.js |
| [Open Protocol & Self-Hosting](https://github.com/mosetta/docs/blob/main/guides/self-hosting-and-platform.md) | Portable `workerd` + S3 + SQLite architecture and self-hosting options |
| [Packages, CLI & Protocol Reference](https://github.com/mosetta/docs/blob/main/guides/packages-and-protocol.md) | Complete CLI flags, tile sides, blueprint format, glossary, and 23-package catalog |

---

## Contributing & Development

Requirements: **Node 22+** and **pnpm 9.15.9** (managed via `corepack`).

```sh
pnpm install
pnpm docs:export      # export the API snapshot for the documentation site
pnpm check            # oxlint + package checks + docs:check + typecheck + unit tests
pnpm test             # everything above + real workerd integration tests
```

## License

[MIT](LICENSE)
