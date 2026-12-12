# mosetta documentation site

The blocks and conceptual guides of mosetta's documentation site (`@mosetta/docs`). The site is an
ordinary site on the platform: its pages are composed from the tile kit's blocks, these site-palette
blocks, the conceptual guides in `guides/`, and the reference gathered from doc comments in the
framework's code.

## Blocks

- `anchorHeading` — a heading a link can land on (`#anchor`), with a permalink `#` and an optional
  badge (`How to`, `Example`, `Pitfall`).
- `code` — lines of code as written, with the language bar and a copy button.
- `callout` — highlighted takeaway box (`why`, `tip`, `note`, `warning`) for architectural insights
  and honest trade-offs.

## Conceptual guides (`guides/`)

- `why-mosetta.md` — why mosaic beats monolith on Day 2 and how it saves time, effort, and money.
- `how-it-works.md` — the four-concept mental model (Tiles, Palettes, Blueprints, Factory).
- `quick-start.md` — two paths: 5-minute Cloud Studio start and building a full-stack React + SQLite tile.
- `compare.md` — honest comparison against AI monolith builders, visual editors, micro-frontends, and PaaS.
- `telemetry.md` — investigate site health with MQL, alerts, dashboards, and MCP.
- `self-hosting-and-platform.md` — open-source protocol freedom vs managed Mosetta Cloud convenience.

## Building and publishing

```bash
node ../../packages/cli/bin/mosetta.mjs build --root . --released https://code.mosetta.org/projects/platform/index.json
node ../../packages/cli/bin/mosetta.mjs push --root .
```

Host binding lives outside `package.json` in `.mosetta/publish.json` (managed via `mosetta login` / `mosetta link`) or can be passed directly with `MOSETTA_*` environment variables and CLI flags (`--cabinet`, `--api`, `--target-path`, `--project`, `--palette-id`).

Pages are laid out by `tools/docs/compose.mjs` from `apps/docs/guides/` and the repository's
packages, through the installation's MCP server.
