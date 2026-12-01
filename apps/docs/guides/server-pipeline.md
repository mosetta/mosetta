---
title: Server Pipeline & the Serverless Isolate Model
shortTitle: Server Pipeline & Serverless
group: Architecture
description: How Mosetta runs multi-tenant SSR and tile Server Actions inside isolated workerd V8 contexts with zero ambient authority, revision-keyed caching, and OAuth 2.1 MCP.
slug: server-pipeline
order: 5
---

# Server Pipeline & the Serverless Isolate Model

Most web frameworks assume a long-lived Node.js process where every route, plugin, and middleware shares one memory heap, one set of environment variables, and one database connection pool. That model breaks down as soon as third-party tiles, visual editing, and AI agents share the same platform.

Mosetta runs on a **serverless V8 isolate model** powered by `workerd` (running identically on Cloudflare Workers, on a self-hosted Linux VPS via Docker, or locally via `mosetta dev`).

@diagram ../../../packages/server/docs-assets/server-pipeline-serverless.jpg | Server Pipeline & Serverless Isolates | Request flow through the Factory Router and FactoryGate into short-lived Site Line (SSR) and Action Line (Server Action) isolates, alongside the OAuth 2.1 /mcp plane.

## Why Serverless Isolates Instead of a Node Monolith

In a traditional monolithic server, a memory leak or stray `process.env` read in one widget exposes the entire application. In Mosetta's isolate architecture, **isolation is a runtime guarantee**:

| Property | Traditional Node.js Monolith | Mosetta Serverless Isolate (`workerd`) |
|---|---|---|
| **Process state** | Shared heap across all routes & tenants | Short-lived V8 isolate per execution line; zero cross-request memory assumptions |
| **Secrets & DB access** | Ambient `process.env` readable by any dependency | **Zero ambient authority** — secrets & `DATABASE_TOKEN` injected only when explicitly declared and authorized |
| **Multi-tenancy** | One container per customer or risky shared app | Hundreds of isolated sites served from one `workerd` host with millisecond cold starts |
| **Portability** | Tied to container orchestrator + custom build | Same Web Standard `fetch()` worker contract runs on Cloudflare Workers, VPS `workerd`, and local CLI |

@callout note | Stateless by design | Because every request may land on a fresh isolate, Mosetta server actions never store state in module-level variables. Persistent state lives strictly in the site's SQLite database (`DATABASE_TOKEN`) or immutable S3/Garage objects.

## The Three Execution Planes

When an HTTP request reaches a Mosetta host, the **Factory Router** inspects the hostname and path and hands execution to `FactoryGate`—the single policy boundary that mints scoped capabilities for the request.

### 1. Site Line (Edge SSR + Revision-Keyed Cache)

Visitor requests (`GET /...`) enter the **Site Line**:

1. **Resolve Host & Route:** Match the incoming domain (e.g. `docs.mosetta.app` or a custom domain behind Caddy/Cloudflare) and resolve the active page blueprint revision.
2. **Cache Check:** Published HTML is keyed by `(site, route, revision, language)`. Cache hits return in single-digit milliseconds without booting React.
3. **Isolated SSR Render:** On a cache miss, a dedicated Site Line isolate renders the blueprint's React tree, runs any SSR-enabled tile loaders, collects per-tile CSS links, and streams full SEO-ready HTML + hydration payload.
4. **Draft Previews:** Signed preview links bypass the public cache and render a specific draft sequence so editors and AI agents can inspect changes safely before publishing.

### 2. Action Line (Tile Server Actions)

When a tile invokes `useServerAction(token)` or `useServerActionStream(token)`, the request enters an isolated **Action Line** (`POST /__mosetta__/action/...`):

```ts title="tiles/waitlist/waitlist.server.ts"
import { DiInject } from '@mosetta/di';
import {
  DATABASE_TOKEN,
  DiServerAction,
  ServerAction,
  defineServerSide,
} from '@mosetta/server-action/server';
import type { ICreateSchema, IDatabase, IServerActionPayload } from '@mosetta/server-action/server';
import { joinWaitlistToken } from './waitlistCommon';

@DiServerAction(joinWaitlistToken, { description: 'Add an email to the site waitlist', tool: true })
class JoinWaitlistAction extends ServerAction<{ email: string }, { count: number }> {
  constructor(@DiInject(DATABASE_TOKEN) private readonly db: IDatabase) {
    super();
  }

  authorize() {
    return true; // Explicit public signup gate; check caller.may for admin actions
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
    return { count: row?.count ?? 0 };
  }
}

export default defineServerSide({ services: [JoinWaitlistAction] });
```

Notice what the Action Line enforces **before** a single line of your handler runs:
- **Explicit `authorize()` gate:** Every server side must declare an authorization rule; there is no accidental "public by default" admin handler.
- **Scoped capabilities via `inject()`:** `DATABASE_TOKEN` connects exclusively to *that site's* isolated SQLite database. Declared secrets (`secret('STRIPE_KEY')`) are minted only for the site and tile that own them.
- **Streaming native to Web Standards:** AI chats, live logs, and incremental workflows stream directly over `ReadableStream` / Server-Sent Events via `useServerActionStream`.

### 3. The `/mcp` AI & Automation Plane

Every Mosetta installation exposes a standards-compliant **Model Context Protocol (MCP)** endpoint at `/mcp` secured by **OAuth 2.1 + PKCE** and scoped project permissions:

- AI assistants (Claude Code, Codex, Antigravity, or Mosetta's built-in Studio assistant) authenticate with the exact same role ceilings as human team members.
- Edits always target **drafts** (`create_draft`, `edit_draft`, `save_draft`), never mutating live traffic directly.
- Every draft passes strict Zod schema validation against the site's released tile catalog before `publish_page` is allowed.

```cards
- [Data, SQLite & Garage S3](/data-and-storage) | database | See how Primary Registry SQL, Per-Site App SQLite, and Garage v2 / R2 / S3 object storage work underneath.
- [Frontend & Render Tree](/frontend-architecture) | code | Trace how SSR output hydrates into memoized tile boundaries in the browser.
- [@mosetta/server-action Reference](/server-action) | book | Full API documentation for ServerActionToken, authorize(), DATABASE_TOKEN, and streaming actions.
```
