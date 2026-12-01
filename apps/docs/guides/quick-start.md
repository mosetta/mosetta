---
title: Quick Start — Studio & First Tile in Code
description: Launch your first mosaic site in minutes in Mosetta Cloud, or build and push a full-stack React + SQLite tile from your terminal.
slug: quick-start
order: 3
---

# Quick Start: Two Paths to Your First Live Mosaic

You can start with Mosetta in the browser in under five minutes—or jump straight into TypeScript and build your own full-stack tile locally. Both paths work on the exact same site.

## Path A: Start in Mosetta Cloud (5 minutes)

1. **Describe what you need** at [platform.mosetta.org/start](https://platform.mosetta.org/start)—or paste the URL of an existing website you want to migrate into tiles.
2. **Review the live page plan:** The assistant asks a few focused questions about your goals and draws the pages it will build first.
3. **Watch the mosaic assemble:** Pages are built live in a draft beside the chat. Click any tile to adjust settings, switch variants, paste content from Google Docs, or translate into additional languages.
4. **Preview and publish:** Share a preview link with teammates, then click **Publish**. Your site is live immediately on `<name>.mosetta.app`—or mounted behind your own domain (such as `yourproduct.com/blog`) via path rewrites.

## Path B: Author a Full-Stack Tile Locally (Node 22+)

Scaffold a standalone Mosetta project in 30 seconds — no cloud account or Docker required:

```bash
npm create mosetta@latest my-site
cd my-site
npm install
npx mosetta dev
```

@callout tip | Interactive showcase included | Every `mosetta build` automatically generates a browsable `index.html` tile showcase in `dist/public/`, and `mosetta build --spa` emits a standalone static bundle ready for any CDN.

### 1. Sign in with the CLI (when pushing to a remote host)

```bash
npx mosetta login
```

This opens a browser confirmation flow and stores a scoped CLI token locally—no raw storage keys required.

### 2. Create a tile with UI, settings, and SQLite backend

A tile lives in a single folder under `tiles/<name>/`:

```text
tiles/waitlist/
  waitlistCommon.ts
  waitlist.settings.ts
  waitlist.component.tsx
  waitlist.server.ts
  waitlist.styles.css
```

Define the shared action token (`waitlistCommon.ts`):

```ts
import { ServerActionToken } from '@mosetta/server-action';

export const joinWaitlistToken = new ServerActionToken<{ email: string }, { count: number }>('joinWaitlist');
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

```tsx
import { defineComponentSide, useServerAction, useSettings } from '@mosetta/react';
import { joinWaitlistToken } from './waitlistCommon';

export default defineComponentSide<{ heading: string }>({
  Component() {
    const { heading } = useSettings<{ heading: string }>();
    const join = useServerAction(joinWaitlistToken);
    return (
      <section>
        <h3>{heading}</h3>
        <button type="button" onClick={() => join.run({ email: 'alex@example.com' })}>
          Join waitlist ({join.data?.count ?? 0})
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

`mosetta dev` runs the exact same `workerd` runtime and local SQLite database (`.mosetta/database/`) with ~15 ms incremental rebuilds.

When ready, build and publish your versioned palette:

```bash
npx mosetta build
npx mosetta push
```

Your new tile appears immediately in the visual editor's picker—ready to drop onto any page without rebuilding or redeploying the site.

Next: see [How Mosetta Compares](/compare) or [Open Protocol & Self-Hosting](/self-hosting-and-platform).
