---
title: Quick Start — Studio & First Tile in Code
shortTitle: Quick Start
group: Getting Started
description: Launch your first mosaic site in minutes in Mosetta Cloud, or build and push a full-stack React + SQLite tile from your terminal.
slug: quick-start
order: 3
---

# Quick Start: Two Paths to Your First Live Mosaic

You can start with Mosetta in the browser in under five minutes—or jump straight into TypeScript and build your own full-stack tile locally. Both paths work on the exact same site.

## Path A: Start in Mosetta Cloud (5 minutes)

```steps
### Describe what you need
Open platform.mosetta.org/start and describe your site—or paste the URL of an existing website you want to migrate into tiles.

### Review the live page plan
The assistant asks focused questions about your goals and outlines the pages it will assemble first.

### Refine tiles visually
Pages build live in a draft beside the chat. Click any tile to edit settings, switch variants, or translate into additional languages.

### Preview and publish
Share a draft preview link with teammates, then click Publish. Your site goes live immediately on your subdomain or behind your custom domain.
```

## Path B: Author a Full-Stack Tile Locally (Node 22+)

Scaffold a standalone Mosetta project in 30 seconds — no cloud account or Docker required:

```tabs
=== npm bash
npm create mosetta@latest my-site
cd my-site
npm install
npx mosetta dev

=== pnpm bash
pnpm create mosetta@latest my-site
cd my-site
pnpm install
pnpm exec mosetta dev

=== bun bash
bun create mosetta@latest my-site
cd my-site
bun install
bunx mosetta dev
```

@callout tip | Interactive showcase included | Every `mosetta build` automatically generates a browsable `index.html` tile showcase in `dist/public/`, and `mosetta build --spa` emits a standalone static bundle ready for any CDN.

### 1. Sign in with the CLI (when pushing to a remote host)

```bash
npx mosetta login
```

This opens a browser confirmation flow, stores a scoped CLI token locally, and links `.mosetta/publish.json` (git-ignored) so host URLs stay out of your `package.json`. CI pipelines can skip `.mosetta/publish.json` completely by passing `MOSETTA_*` environment variables or CLI flags (`--cabinet`, `--api`, `--target-path`).

### 2. Create a tile with UI, settings, and SQLite backend

By convention `mosetta add tile` places each tile under `tiles/<name>/` and registers it in `package.json#exports` (though `package.json#exports` can point to any path):

```text
tiles/waitlist/
  waitlistCommon.ts
  waitlist.settings.ts
  waitlist.component.tsx
  waitlist.server.ts
  waitlist.styles.css
```

Define the shared action token (`waitlistCommon.ts`):

```ts title="tiles/waitlist/waitlistCommon.ts"
import { ServerActionToken } from '@mosetta/server-action/core';

export const joinWaitlistToken = new ServerActionToken<{ email: string }, { count: number }>({
  actionName: 'joinWaitlist',
});
```

Define the typed settings schema (`waitlist.settings.ts`):

```ts
import { bindable, settingsOf, z } from '@mosetta/settings';

export const settings = settingsOf<{ heading: string }>()(
  z.object({
    heading: bindable(z.string().min(1).describe('Waitlist headline')),
  }),
);
```

Define the server side using the site's built-in SQLite database (`waitlist.server.ts`):

```ts
import { DATABASE_TOKEN, DiInject, DiServerAction, defineServerSide, ServerAction } from '@mosetta/server-action/server';
import type { ICreateSchema, IDatabase, IServerActionPayload } from '@mosetta/server-action/server';
import { joinWaitlistToken } from './waitlistCommon';

@DiServerAction(joinWaitlistToken, { description: 'Add an email to the waitlist', tool: true })
class JoinWaitlist extends ServerAction<{ email: string }, { count: number }> {
  constructor(@DiInject(DATABASE_TOKEN) private readonly db: IDatabase) {
    super();
  }

  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ email: builder.string().email() });
  }

  async action({ input }: IServerActionPayload<{ email: string }>) {
    await this.db.exec('CREATE TABLE IF NOT EXISTS waitlist (email TEXT PRIMARY KEY)');
    await this.db.prepare('INSERT OR IGNORE INTO waitlist (email) VALUES (?)').bind(input.email).run();
    const row = await this.db.prepare('SELECT COUNT(*) AS count FROM waitlist').first<{ count: number }>();
    return { count: row?.count ?? 0 };
  }
}

export default defineServerSide({ services: [JoinWaitlist] });
```

Define the React UI side (`waitlist.component.tsx`):

```tsx title="tiles/waitlist/waitlist.component.tsx"
import { defineComponentSide, useSettings } from '@mosetta/react';
import { EServerActionStart, useServerAction } from '@mosetta/react/server-action';
import { joinWaitlistToken } from './waitlistCommon';

export default defineComponentSide<{ heading: string }>({
  Component() {
    const { heading } = useSettings<{ heading: string }>();
    const join = useServerAction({
      token: joinWaitlistToken,
      start: EServerActionStart.START_MANUAL,
    });
    const count = join.isSuccess() ? join.serverData.count : 0;
    return (
      <section>
        <h3>{heading}</h3>
        <button type="button" onClick={() => join.start?.({ email: 'alex@example.com' })}>
          Join waitlist ({count})
        </button>
      </section>
    );
  },
  defaultSettings: () => ({ heading: 'Get early access' }),
});
```

### 3. Run locally and push

```bash
npx mosetta dev
```

`mosetta dev` runs a pure Node.js 22+ isolated runtime (`@mosetta/dev-runtime`, no Docker required) with the same request-isolation contract and local SQLite database (`.mosetta/database/`) plus ~15 ms incremental rebuilds.

When ready, build and publish your versioned palette:

```bash
npx mosetta build
npx mosetta push
```

Your new tile appears immediately in the visual editor's picker—ready to drop onto any page without rebuilding or redeploying the site.

Next: see [How Mosetta Compares](/compare) or [Open Protocol & Self-Hosting](/self-hosting-and-platform).
