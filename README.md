# mosetta

**An open protocol for building and shipping frontends out of very granular, integration-ready
pieces — tiles.**

A developer writes tiles, builds them into a tile palette and drops it on any static server — a
**tile host**. A content manager points a site at its tile hosts, gets every tile they offer, lays
pages out of those tiles in a visual editor, and publishes. A page is a **blueprint** — content, not
code: publishing writes a new revision of it, so a page change needs no rebuild and no redeploy, and a
code change needs no coordination with the people editing pages. The **factory** puts a blueprint
and its tiles together into what the visitor sees — a **mosaic**.

> **Status: pre-1.0.** The protocol is the implementation — it works end to end (build, dev server,
> editor, server rendering, server actions), though pre-1.0 APIs may still evolve between releases.

## What makes it different

- **The unit of reuse is a tile, not an app.** Every tile carries its own version, settings schema,
  editor form and optional server code.
- **One page mixes tile hosts.** Tiles from several independent hosts render side by side; versions
  are exact in every reference, and different versions of the same tile can coexist.
- **Publishing is not deploying.** Code ships when the developer publishes a tile palette; content
  ships when the manager presses publish — the two never block each other.
- **One renderer everywhere.** The same tiles run in the browser, at build time (static output) and
  inside the factory's server lines for SSR.

## A tile

A tile is a folder under `tiles/` whose files are its *sides* — `tiles/<name>/<name>.<side>.tsx`:

| Side | File | What it is |
|---|---|---|
| `component` | `card.component.tsx` | what the visitor sees |
| `editor` | `card.editor.tsx` | the settings form shown in the visual editor |
| `settings` | `card.settings.ts` | the settings schema (zod) — the editor and the assistant read it |
| `server` | `card.server.ts` | server actions, run in an action line |
| `script` | `main.script.tsx` | browser entry of a page's root tile |
| `ssr` | `main.ssr.tsx` | the root renderer (generated unless you write one) |

A component side reads its settings from a hook — the content manager fills them in the editor:

```tsx
import { defineComponentSide, useChildren, useSettings } from '@mosetta/react';

interface IGreetingSettings { text: string }

export default defineComponentSide<IGreetingSettings>({
  Component() {
    const { text } = useSettings<IGreetingSettings>();
    // a slot exists only where the tile renders one; `max` tells the editor how much fits
    return <section><h1>{text}</h1>{useChildren({ max: 'many' })}</section>;
  },
  defaultSettings() {
    return { text: 'Hello' };
  },
});
```

The editor side edits the same settings as a draft:

```tsx
import { defineEditorSide, useSettingsDraft } from '@mosetta/react';

export default defineEditorSide({
  Component() {
    const { draft, update } = useSettingsDraft<IGreetingSettings>();
    return <input value={draft.text}
                  onChange={(e) => update({ text: e.target.value })} />;
  },
});
```

Every tile is addressed by a full id that carries everything needed to resolve it:
`_ns_<brand>_t_<side>_n_<name>_v_<version>` — whose it is (the tile brand), which side, its name and
its exact version. Where it lies and which bytes it has are not in the id: the tile host's descriptor
(`modules.json`) says that.

## Pages are blueprints

A page is a blueprint: a tree of nodes, each naming a tile by full id and carrying that tile's
settings. Blueprints live as revisions (`pages/<name>/page.json` + `versions/<n>.json`) and move
through `draft → published → archived`; published revisions are immutable, exactly one is live.

```jsonc
{
  "id": "home",
  "pattern": "/",
  "ssr": true,
  "reference": "_ns_shop_t_component_n_main_v_0_0_1",
  "children": [
    {
      "id": "node-1",
      "reference": "_ns_shop_t_component_n_greeting_v_0_0_1",
      "settings": { "text": "Hello" },
      "children": []
    }
  ]
}
```

The bundled editor (`@mosetta/editor`) is itself an ordinary tile palette built on the protocol:
block picker, page tree, inspector and an isolated preview of the draft.

## Server actions

Server code ships with the frontend. A server side declares actions and says who may call each; the
client calls them through a hook, and during server rendering the very same call runs on the server,
so the page arrives with data already in it:

```ts
// greeting.server.ts
const greetToken = new ServerActionToken<{ q: string }, { answer: string }>({ actionName: 'greet' });

@DiServerAction(greetToken)
class GreetAction extends ServerAction<{ q: string }, { answer: string }> {
  authorize() {
    return true; // anyone may ask
  }

  action({ input }: IServerActionPayload<{ q: string }>) {
    return Promise.resolve({ answer: `hello ${input.q}` });
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ q: builder.string() });
  }
}

export default defineServerSide({ services: [GreetAction] });
```

```tsx
const data = useServerAction({ token: greetToken, input: { q: 'world' } });
```

Actions run in action lines (workerd Worker Loader) — untrusted by construction, with privileges
handed in explicitly rather than assumed.

## Tile palettes & decentralized hosts

`mosetta build` produces a deployable tile palette:

- `dist/public/` — everything the browser may see: tile side artifacts, `modules.json` descriptor,
  shared package tiles, stylesheets, per-route HTML, and an auto-generated interactive `index.html`
  showcase page for every exported tile. Deploy it to any CDN, S3 bucket, or GitHub Pages.
- `dist/private/` — server-only artifacts (server sides, root renderers). Deploy it to private
  storage; it never reaches the browser.
- `mosetta build --spa` — emits a standalone client-only SPA bundle (`index.html` + `spa-config.json`)
  that mounts directly on static hosting and loads tiles from any external palette URL.
- `<MosaicProvider />` & `<Mosaic />` (`@mosetta/react/mosaic`) — embed a blueprint and external tile
  palettes inside any existing React, Vite, or Next.js application.

Artifacts are named `System.register` units. A formula resolver maps a tile's full id to its URL, so
no import map has to be shipped or regenerated, and tiles from different tile hosts resolve
independently.

In development a single process serves everything: workerd holds the factory, static assets, the
content write channel and live reload on one port, while node only builds and watches files. That
makes the dev server tunnelable — a production site can take tiles straight from a developer's
machine.

## 2-Minute Quickstart

Create a standalone project anywhere with Node 22+:

```sh
npm create mosetta@latest my-site
cd my-site
npm install
npx mosetta dev                  # visual editor + live SSR dev server
```

Or explore the full two-palette storefront showcase in [`examples/merch-shop/`](examples/merch-shop/README.md)
(separate UI Kit palette + storefront palette with SQLite Server Actions, auto showcase, and `--spa` mode).

### Developing inside this monorepo

Requirements: Node 22+ and pnpm 9 (pinned through `packageManager`).

```sh
pnpm install
pnpm dev:playground              # fast single-app dev server with editor on http://127.0.0.1:3000 (no Docker)
```

## Self-Hosting & Deployment Targets

Mosetta separates portable application code from infrastructure adapters under `deploy/`:

| Mode | Command / Directory | When to use |
|---|---|---|
| **Single-app dev** | `pnpm dev:playground` | Fast tile and page iteration directly on `workerd` — zero Docker required. |
| **Static SPA / CDN** | `mosetta build --spa` | Client-only site loading tiles from any static CDN or S3 URL — zero platform backend needed. |
| **Full local platform** | `pnpm dev:platform` (`deploy/local/`) | Full multi-tenant stack (`supabase/edge-runtime` + `sqld` + `Garage v2` + `Caddy` + built-in `dev-idp`) at `https://*.mosetta.localhost`. Stop with `pnpm dev:platform:down`, reset with `pnpm dev:platform:reset`. |
| **Self-hosted VPS** | [`deploy/vps/`](deploy/vps/README.md) | One-command Linux VPS installer (`install.sh`) using prebuilt GHCR multi-arch images, automatic HTTPS & custom site domains (`on_demand_tls`), optional Pocket ID passkey OIDC (`--profile idp`), and encrypted offsite S3 backups (`--profile backup`). |

Deploy a production VPS in one command (Docker only, no git checkout or Node required):

```sh
curl -fsSL https://raw.githubusercontent.com/mosetta/mosetta/main/deploy/vps/install.sh | sh
```

A site is a folder with `mosetta.json` (its tile brand + the tile palettes it uses), `tiles/` and
`pages/`:

```jsonc
{
  "brand": "shop",
  "type": "library",
  "libraries": ["@mosetta/ui-kit-react"],
  "devLibraries": ["@mosetta/editor"]
}
```

### CLI

```
mosetta init   [dir] [--template starter|blank|blog] [--brand <name>] [--yes]
mosetta dev    [--root <dir>] [--port <n>] [--write] [--no-typecheck]
mosetta build  [--root <dir>] [--out <dir>] [--spa] [--tile-host <brand=url>] [--no-typecheck]
mosetta export --site <id|domain> [--out <file.tar.gz>]
mosetta import <file.tar.gz> [--site <id|domain>]
```

`dev` builds in memory (`--write` mirrors the build to `dist/` for inspection) and type-checks in a
watch companion; `build` gates the production output on a clean type check. Sites can be exported
as portable `mosetta-site-v1` `.tar.gz` archives and imported onto any other Mosetta host.

## Words

Code is **tiles**, content is **blueprints**, running requests is the **factory**; a tile and a
blueprint made in the factory give a **mosaic**.

| Word | Meaning |
|---|---|
| tile | a unit of code with a full id; several sides (`component`, `editor`, `server`, …) |
| tile brand | whose tiles these are: `mosetta-ui`, `shop` (`_ns_` in the id) |
| tile palette | a released set of tiles of one brand, with versions |
| tile host | where tiles lie: a public store (for browsers) and a private one, each with a descriptor |
| blueprint | a page as JSON: a tree of nodes naming tiles |
| factory | what turns a request into an answer: the factory gate decides where it goes and lays a line from the tiles it needs |
| mosaic | what the factory makes of a blueprint and its tiles: HTML on the server, a live page in the browser |

## Repository layout

| Package | What it does |
|---|---|
| `@mosetta/core` | framework-agnostic models: tile references, blueprints, error hierarchy |
| `@mosetta/di` | dependency injection: contracts, tokens, scopes |
| `@mosetta/runtime` | browser runtime: page start, version resolver, tile loader |
| `@mosetta/react` | react binding: side definers, hooks, blueprint renderer, DI bridge, mount entry |
| `@mosetta/build` | portable build core — runs in node, CI or the platform's tile forge, on native or wasm bundlers |
| `@mosetta/cli` | node environment around the build core: dev server, publishing |
| `@mosetta/server` | the factory for workerd: the factory gate, site lines, server rendering, dev worker |
| `@mosetta/router` | line instructions and the universal glue the factory gate lays lines with |
| `@mosetta/server-action` | server actions: tokens, serialization, client hook, the action line side |
| `@mosetta/stores` | store connectors: stores, operations, web/s3 connectors, request signing, tile hosts |
| `@mosetta/content` | content domain: blueprints, revisions, schemas, editing session |
| `@mosetta/editor` | the visual editor tile palette |
| `@mosetta/ui` | base css library (prefix-scoped tailwind primitives) |
| `@mosetta/ui-kit-react` | stock blocks: stack, heading, text, button, card, image, dock |

`apps/` holds runnable sites built on the protocol.

## Development

```sh
pnpm check   # lint + type check + unit tests
pnpm test    # everything above plus the integration suite (real builds, real workerd)
```

Integration tests spawn real dev servers and workerd processes on dynamic ports, so they can run
next to your own dev server.

## License

MIT
