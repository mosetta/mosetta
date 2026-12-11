---
title: Server Pipeline & the Serverless Isolate Model
shortTitle: Server Pipeline & Serverless
group: Architecture
description: How Mosetta runs multi-tenant SSR, tile Server Actions, and custom API endpoints inside portable Web Standard V8 isolates with zero ambient authority, revision-keyed caching, and OAuth 2.1 MCP.
slug: server-pipeline
order: 5
---

# Server Pipeline & the Serverless Isolate Model

Most web frameworks assume a long-lived Node.js process where every route, plugin, and middleware shares one memory heap, one set of environment variables, and one database connection pool. That model breaks down as soon as third-party tiles, visual editing, and AI agents share the same platform.

Mosetta runs on a **portable serverless V8 isolate model** built strictly on Web Standards (`fetch`, `Request`, `Response`, `ReadableStream`, Web Crypto). The exact same tile code executes across three interchangeable host adapters:

- **Local dev (`mosetta dev`):** Pure Node.js 22+ (`@mosetta/dev-runtime`, isolated worker threads + `node:sqlite`, enforcing production memory/CPU/subrequest limits with zero Docker required).
- **Self-hosted VPS:** Open-source Deno **`supabase/edge-runtime`** (`@mosetta/vps`) paired with Caddy automatic HTTPS, `sqld` (libSQL), and Garage v2 S3.
- **Mosetta Cloud:** Managed global edge isolates paired with isolated SQLite and R2 object storage.

@diagram ../../../packages/server/docs-assets/server-pipeline-serverless.jpg | Server Pipeline & Serverless Isolates | Request flow through the Factory Router and FactoryGate into short-lived Site Line (SSR) and Action Line (Server Action) isolates, alongside the OAuth 2.1 /mcp plane.

## Why Serverless Isolates Instead of a Node Monolith

In a traditional monolithic server, a memory leak or stray `process.env` read in one widget exposes the entire application. In Mosetta's isolate architecture, **isolation is a runtime guarantee**:

| Property | Traditional Node.js Monolith | Mosetta Portable V8 Isolates |
|---|---|---|
| **Process state** | Shared heap across all routes & tenants | Short-lived isolate per execution line; zero cross-request memory assumptions |
| **Secrets & DB access** | Ambient `process.env` readable by any dependency | **Zero ambient authority** — secrets (`SECRETS_TOKEN`) & SQLite (`DATABASE_TOKEN`) injected only when declared and authorized |
| **Multi-tenancy** | One container per customer or risky shared app | Hundreds of isolated sites served from one host with millisecond cold starts |
| **Portability** | Tied to container orchestrator + custom glue | One Web Standard `fetch()` contract runs identically on local Node.js, self-hosted VPS (Deno Edge Runtime), and Mosetta Cloud |

@callout note | Stateless by design | Because every request may land on a fresh isolate, Mosetta server actions never store state in module-level variables. Persistent state lives strictly in the site's SQLite database (`DATABASE_TOKEN`) or immutable S3/Garage objects.

## The Three Execution Planes

When an HTTP request reaches a Mosetta host, `FactoryGate`—the single policy boundary—normalizes the URL (stripping tracking query params via `cache.ignoreQuery` while preserving preview/doc flags) and mints scoped capabilities for the request.

### 1. Site Line (Edge SSR + Revision-Keyed Cache)

Visitor requests (`GET /...`) enter the **Site Line**:

1. **Resolve Host & Route:** Match the incoming domain (e.g. `docs.mosetta.app` or a custom domain behind Caddy) and resolve the active page blueprint from the site's atomic `manifest.json`.
2. **Cache Check:** Published HTML is keyed by `(site, route, content generation, language)`. Cache hits return in single-digit milliseconds without booting React.
3. **Isolated SSR Render:** On a cache miss, the Site Line isolate renders the blueprint's React tree, waits for SSR-enabled actions and dynamic `<head>` tags (`allReady`), collects per-tile CSS links, and emits SEO-ready HTML. If any tile fails during SSR, it degrades cleanly into a client shell marked `x-mosetta-degraded` (never cached at the edge, never a 500 white screen).
4. **Draft Previews:** Signed preview links bypass the public cache and render a specific draft sequence so editors and AI agents can inspect changes safely before publishing.

### 2. Action Line (Tile Server Actions, Secrets & Custom Endpoints)

When a tile calls `useServerAction({ token })` or `useServerActionStream({ token })`, the request enters an isolated **Action Line** at `POST /api/server-action/<full-tile-id>/<actionName>`:

```ts title="tiles/waitlist/waitlist.server.ts"
import { DiInject } from '@mosetta/di';
import {
  DATABASE_TOKEN,
  DiServerAction,
  SECRETS_TOKEN,
  ServerAction,
  defineServerSide,
} from '@mosetta/server-action/server';
import type { ICreateSchema, IDatabase, ISecrets, IServerActionPayload } from '@mosetta/server-action/server';
import { joinWaitlistToken } from './waitlistCommon';

@DiServerAction(joinWaitlistToken, { description: 'Add an email to the site waitlist', tool: true })
class JoinWaitlistAction extends ServerAction<{ email: string }, { count: number }> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets,
  ) {
    super();
  }

  authorize() {
    return true; // Explicit public signup gate; use can(caller, '...', place) for restricted actions
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ email: builder.string().email() });
  }

  async action({ input }: IServerActionPayload<{ email: string }>) {
    const email = input.email.trim().toLowerCase();
    await this.db.exec('CREATE TABLE IF NOT EXISTS waitlist (email TEXT PRIMARY KEY, created_at TEXT)');
    await this.db
      .prepare('INSERT OR IGNORE INTO waitlist (email, created_at) VALUES (?, ?)')
      .bind(email, new Date().toISOString())
      .run();
    const row = await this.db.prepare('SELECT COUNT(*) AS count FROM waitlist').first<{ count: number }>();
    const webhook = await this.secrets.get('SLACK_WEBHOOK');
    if (webhook) await fetch(webhook, { method: 'POST', body: JSON.stringify({ email }) });
    return { count: row?.count ?? 0 };
  }
}

export default defineServerSide({ services: [JoinWaitlistAction] });
```

#### Declarative Host Capabilities (`capabilities` / `optionalCapabilities`)

Actions declare the host grants they need on `@DiServerAction` / `@DiServerStreamAction` (`mosetta build` records them in the palette's private `manifest.json` so hosts read them from cached catalog metadata with zero extra SQL):

- `'block.settings'` — reads the calling block's settings (`IBlock`) via `x-mosetta-block-origin` (requires `blockContext: true` on the matching `ServerActionToken`; `mosetta build` rejects mismatches). Actions without `'block.settings'` skip `BlockReader` on the server and automatically deduplicate client queries page-wide.
- `'content.read'` — private site content store read grant (`ResourceStoreCapability`).
- `'host.outbound'` — delegated host/API callback pass (`SITE_TOKEN.fetch`, content mutations, project memory).

Actions that declare none of these (`capabilities: []`) run on the automatic fast path without minting store or callback grants. If host policy disables a required capability, the gate fails closed with `403 FORBIDDEN` before starting the isolate; disabling an `optionalCapabilities` entry omits that grant so the action degrades cleanly. Future host extensions will use the same fields for `'db'`, `'telemetry'`, and `'secrets'`.

#### Explicit Authorization (`authorize()` + `can()`)

Every `ServerAction` and `ServerEndpoint` must implement `authorize()`—it is abstract, so code without an explicit access check does not even compile:
- Returning `false` rejects the call before `action()` runs (`401` when anonymous, `403` when signed in).
- For team/editor checks, ask `can(caller, 'content.publish', 'pages/blog/*')` from `@mosetta/server-action/access`. Hosts expand user roles into flat permission allowances before vouching for `caller`, so tile code checks **permissions, never role names**.
- Public callers are bounded automatically by host limits before reaching your code: **30 req/min per tile** (`429`), **64 KB max body** (`413`), and **same-origin check** (`403 CROSS_ORIGIN`).

#### Scoped Secrets (`SECRETS_TOKEN`)

Secrets (`UPPER_SNAKE_CASE`, max 8 KB) are sealed with AES-GCM bound to `(site, scope, name)` and never placed in environment variables. Scopes cascade from narrowest to widest:
- `/<pkg>/<tile>` (one tile, any version, e.g. `/@acme/billing/pay`) → overrides `/<pkg>` (the site's palette, e.g. `/@acme/billing`) → overrides `/` (all palettes on the site).
- Set via Cabinet **Secrets** tab, CLI stdin (`mosetta secret put STRIPE_KEY --site acme --tile billing < key.txt`), or locally in `.mosetta/secrets.json` (git-ignored).
- SSR page renders **never** receive secrets or `DATABASE_TOKEN`—only authorized server actions and endpoints do.

#### Custom HTTP Endpoints (`@DiServerEndpoint`)

Alongside typed RPC actions, a `.server.ts` file can expose full HTTP handlers (webhooks, RSS feeds, OAuth callbacks) via `@DiServerEndpoint('stripeHook', { description: '...', route: '/hooks/stripe' })` extending `ServerEndpoint`, with optional Zod endpoint settings and `authorize()`. Editors mount and publish them under **API** in the workbench, sharing the exact same route table as pages so collisions are impossible.

### 3. The `/mcp` AI & Automation Plane

Every Mosetta site can expose a standards-compliant **Model Context Protocol (MCP)** endpoint at `/mcp` secured by **OAuth 2.1 + PKCE** and dynamic client registration:

- Any `@DiServerAction` marked `{ tool: true }` (plus all editor content tools) is automatically exposed as an MCP tool with its Zod input schema converted to JSON Schema.
- AI assistants (Claude, Codex, Antigravity, or Mosetta Studio) authenticate with the exact same permission ceilings as the signing-in human (an intersection of user permissions and program key permissions).
- Edits always target **drafts** (`create_draft`, `edit_draft`, `save_draft`), never mutating live traffic directly, and must pass catalog Zod validation before `publish_page`.

```cards
- [Data, SQLite & Garage S3](/data-and-storage) | database | See how Primary Registry SQL, Per-Site App SQLite, and Garage v2 / R2 / S3 object storage work underneath.
- [Frontend & Render Tree](/frontend-architecture) | code | Trace how SSR output hydrates into memoized tile boundaries in the browser.
- [@mosetta/server-action Reference](/server-action) | book | Full API documentation for ServerActionToken, authorize(), DATABASE_TOKEN, and streaming actions.
```
