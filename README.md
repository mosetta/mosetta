# distrojs

**An open protocol for building and shipping frontends out of very granular, integration-ready
micro-frontends — modules.**

A developer writes a module, builds it and drops the artifacts on any static server — a
**provider**. A content manager points an application at that provider URL, gets every module the
provider offers, composes pages out of those modules in a visual editor, and publishes. Publishing
writes a content revision, so a page change needs no rebuild and no redeploy; a code change needs no
coordination with the people editing pages.

> **Status: pre-1.0.** The protocol is the implementation — it works end to end (build, dev server,
> editor, server rendering, server actions), but the packages are not on npm yet and the APIs still
> move between versions.

## What makes it different

- **The unit of reuse is a component, not an app.** Every module carries its own version, settings
  schema, editor form and optional server code.
- **One page mixes providers.** Modules from several independent providers render side by side;
  versions are exact in every reference, and different versions of the same module can coexist.
- **Publishing is not deploying.** Code ships when the developer publishes artifacts; content ships
  when the manager presses publish — the two never block each other.
- **One renderer everywhere.** The same modules run in the browser, at build time (static output)
  and inside server isolates for SSR.

## A module

A module is a folder whose files are its *facets* — `<name>/<name>.<facet>.tsx`:

| Facet | File | What it is |
|---|---|---|
| `component` | `card.component.tsx` | what the visitor sees |
| `editor` | `card.editor.tsx` | the settings form shown in the visual editor |
| `server` | `card.server.ts` | server actions, executed in an isolate |
| `script` | `main.script.tsx` | browser entry of a page root |
| `ssr` | `main.ssr.tsx` | server rendering entry (generated unless you write one) |
| `router` | `router.router.ts` | routing rules (generated unless you write one) |

A component facet reads its settings from a hook — the content manager fills them in the editor:

```tsx
import { defineComponentModule } from '@distrojs/react';
import { useChildren, useSettings } from '@distrojs/react/hooks';

interface IGreetingSettings { text: string }

export default defineComponentModule<IGreetingSettings>({
  Component() {
    const { text } = useSettings<IGreetingSettings>();
    // a slot exists only where the module renders one; `max` tells the editor how much fits
    return <section><h1>{text}</h1>{useChildren({ max: 'many' })}</section>;
  },
  defaultSettings() {
    return { text: 'Hello' };
  },
});
```

The editor facet edits the same settings as a draft:

```tsx
import { defineEditorModule } from '@distrojs/react';
import { useSettingsDraft } from '@distrojs/react/hooks';

export default defineEditorModule({
  Component() {
    const { draft, update } = useSettingsDraft<IGreetingSettings>();
    return <input value={draft.text}
                  onChange={(e) => update({ text: e.target.value })} />;
  },
});
```

Every module is addressed by a full id that carries everything needed to resolve it:
`_ns_<namespace>_t_<facet>_n_<name>_v_<version>`.

## Pages are content, not code

A page is a tree of nodes; each node references a module by full id and carries that module's
settings. Pages live as revisions on disk (`pages/<name>/page.json` + `versions/<n>.json`) and move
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

The bundled editor (`@distrojs/editor`) is itself an ordinary distributive built on the protocol:
palette, page tree, inspector and an isolated preview of the draft.

## Server actions

Server code ships with the frontend. A server facet declares actions; the client calls them through
a hook, and during server rendering the very same call executes on the server, so the page arrives
with data already in it:

```ts
// greeting.server.ts
const greetToken = new ServerActionToken<{ q: string }, { answer: string }>({ actionName: 'greet' });

@DiServerAction(greetToken)
class GreetAction extends ServerAction<{ q: string }, { answer: string }> {
  action({ input }: IServerActionPayload<{ q: string }>) {
    return Promise.resolve({ answer: `hello ${input.q}` });
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ q: builder.string() });
  }
}

export default defineServerActionsModule({ services: [GreetAction] });
```

```tsx
const data = useServerAction({ token: greetToken, input: { q: 'world' } });
```

Actions run in isolates (workerd Worker Loader) — untrusted by construction, with privileges handed
in explicitly rather than assumed.

## Distribution

`distrojs build` produces a deployable static distributive:

- `dist/public/` — everything the browser may see: module artifacts with their descriptors, shared
  dependency artifacts, stylesheets, per-route HTML. Deploy it to a CDN or any static host.
- `dist/private/` — server-only artifacts (action monoliths, routing, server-rendering entries).
  Deploy it to private storage; it never reaches the browser.

Artifacts are named `System.register` units. A formula resolver maps a module's full id to its URL,
so no import map has to be shipped or regenerated, and modules from different providers resolve
independently.

In development a single process serves everything: workerd holds rendering, static assets, the
content write channel and live reload on one port, while node only builds and watches files. That
makes the dev server tunnelable — a production application can consume modules straight from a
developer's machine.

## Quick start

Requirements: Node 22+ and pnpm 9 (pinned through `packageManager`).

```sh
pnpm install
pnpm start:online-store:dev      # demo application with the editor on http://127.0.0.1:3000
pnpm start:online-store:build    # static distributive into apps/online-store/dist
```

An application is a folder with `distro.json` (namespace + the module libraries it uses),
`modules/` and `pages/`:

```jsonc
{
  "namespace": "shop",
  "type": "library",
  "libraries": ["@distrojs/ui-kit-react"],
  "devLibraries": ["@distrojs/editor"]
}
```

### CLI

```
distrojs dev   [--root <dir>] [--port <n>] [--write] [--no-typecheck]
distrojs build [--root <dir>] [--out <dir>] [--no-typecheck]
```

`dev` builds in memory (`--write` mirrors the build to `dist/` for inspection) and type-checks in a
watch companion; `build` gates the production output on a clean type check.

## Repository layout

| Package | What it does |
|---|---|
| `@distrojs/core` | framework-agnostic models: references, trees, pages, error hierarchy |
| `@distrojs/di` | dependency injection: contracts, tokens, scopes |
| `@distrojs/runtime` | browser runtime: page start, version resolver, module loader |
| `@distrojs/react` | react binding: definers, hooks, tree renderer, DI bridge, mount entry |
| `@distrojs/build` | portable build core — runs in node, CI or inside an isolate on wasm engines |
| `@distrojs/cli` | node environment around the build core: dev server, static publishing |
| `@distrojs/server` | render runtime for workerd: runner, routing, server rendering, dev worker |
| `@distrojs/router` | router-module contract: strategies and verdicts |
| `@distrojs/server-action` | server actions: tokens, serialization, client hook, isolate side |
| `@distrojs/provider` | provider model: stores, operations, web/s3 connectors, request signing |
| `@distrojs/content` | content domain: revision model, schemas, editing session |
| `@distrojs/editor` | the visual editor distributive |
| `@distrojs/ui` | base css library (prefix-scoped tailwind primitives) |
| `@distrojs/ui-kit-react` | stock blocks: stack, heading, text, button, card, image, dock |

`apps/` holds runnable applications built on the protocol.

## Development

```sh
pnpm check   # lint + type check + unit tests
pnpm test    # everything above plus the integration suite (real builds, real workerd)
```

Integration tests spawn real dev servers and workerd processes on dynamic ports, so they can run
next to your own dev server.

## License

MIT
