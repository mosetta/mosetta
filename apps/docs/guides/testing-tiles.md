---
title: Testing Tiles and Server Actions
shortTitle: Testing
group: Getting Started
description: Write fast, isolated Vitest tests for Mosetta React tiles and SQLite-backed ServerActions using @mosetta/testing without starting a browser or dev server.
slug: testing-tiles
order: 8
---

# Testing Tiles and Server Actions

Every newly scaffolded Mosetta project ships with **Vitest** and **`@mosetta/testing`** preconfigured so you can verify React tiles, settings, `useServerAction` flows, authorization rules, secrets, and real SQLite queries in milliseconds—locally and in CI.

```bash
pnpm test
```

## Testing React Tiles (`renderTile`)

`renderTile(tile, options)` mounts a `defineComponentSide` tile inside a real `BlueprintRoot` and DI container without starting a dev server or browser.

```ts
import { describe, expect, it } from 'vitest';
import { renderTile } from '@mosetta/testing';
import counterTile from '../tiles/counter/counter.component';

describe('counter tile', () => {
  it('renders settings and invokes bump on click', async () => {
    let count = 3;
    const view = await renderTile(counterTile, {
      settings: { label: 'Visits', counterKey: 'home' },
      actions: {
        read: () => ({ key: 'home', count }),
        bump: (input) => {
          count += (input as { step?: number }).step ?? 1;
          return { key: 'home', count };
        },
      },
    });

    try {
      expect(view.query('.counter__label')?.textContent).toBe('Visits');
      expect(view.query('.counter__value')?.textContent).toBe('3');

      await view.click('.counter__button');
      expect(view.query('.counter__value')?.textContent).toBe('4');
      expect(view.actionCalls.map((call) => call.actionName)).toContain('bump');
    } finally {
      await view.unmount();
    }
  });
});
```

### Controlling Tile Context

`renderTile` accepts options for every runtime hook your tile uses:

- `settings`: merged over `tile.defaultSettings()` (and updated dynamically with `await view.rerender(nextSettings)`).
- `children`: child tile definitions rendered through `useChildren(...)` (including named `slot`s).
- `route`: `{ pattern, params, query }` read by `useRoute()` and `useRouteParam(name)`.
- `previewMode`: `true`, `'fullApp'`, or `'palette'` read by `useIsPreviewMode()`.
- `actions`: mock handlers keyed by `actionName`, returning data or `{ error: { code, message } }` to verify error UI.
- `diOverrides`: typed DI token overrides (`overrideValue`, `overrideFactory`, `overrideMultiValues`) for tiles consuming services via `useDi` or `useDiOptional`.
- `serverSide`: pass a real `defineServerSide(...)` module or `ActionTestEnv` to test the tile end-to-end against real server actions and in-memory SQLite.

## Testing ServerActions with SQLite (`createActionTestEnv`)

`createActionTestEnv(serverSide, options)` runs your `ServerAction` module through the real Mosetta validation, authorization, and DI pipeline backed by an isolated in-memory SQLite database (`node:sqlite`, Node 22+).

```ts
import { describe, expect, it } from 'vitest';
import {
  anonymousCaller,
  authenticatedCaller,
  createActionTestEnv,
} from '@mosetta/testing';
import counterServer from '../tiles/counter/counter.server';
import { bumpCountToken, readCountToken } from '../tiles/counter/counterCommon';

describe('counter server actions', () => {
  it('persists counts in SQLite and rejects invalid input', async () => {
    const env = await createActionTestEnv(counterServer);
    try {
      const bumped = await env.invoke(bumpCountToken, { key: 'home', step: 2 });
      expect(bumped.ok).toBe(true);
      expect(bumped.data).toEqual({ key: 'home', count: 2 });

      const read = await env.invoke(readCountToken, { key: 'home' });
      expect(read.data).toEqual({ key: 'home', count: 2 });

      const invalid = await env.invoke(bumpCountToken, { key: '', step: 99 });
      expect(invalid.ok).toBe(false);
      expect(invalid.status).toBe(400);
    } finally {
      env.dispose();
    }
  });
});
```

### Testing Authorization, Secrets, and Block Settings

Every call to `env.invoke(...)` runs your real `createSchema()` and `authorize()` methods:

- **Anonymous caller (`401`)**: pass `{ caller: anonymousCaller() }`.
- **Forbidden caller (`403`) vs authorized (`200`)**: pass `{ caller: authenticatedCaller({ projectId, permissions: ['posts.write'] }), projectAccess: { projectId, scopeIds: ['common'] } }`.
- **Secrets (`SECRETS_TOKEN`)**: seed `{ secrets: { API_KEY: 'test-key' } }` or update mid-test with `env.setSecret('API_KEY', 'next')`.
- **Block settings (`BLOCK_TOKEN`)**: pass `{ block: { settings: { maxItems: 5 } } }`.
- **Direct SQL inspection**: query or seed the underlying SQLite instance with `env.db.prepare(...)`.

## Testing DI Graphs and Service Overrides (`createTestDi`)

For service-heavy applications built on `@mosetta/di`, use `createTestDi` to construct an isolated container (or clone registrations from your application container without sharing singleton instances), declaratively override tokens with full TypeScript checking, auto-dispose every `IDisposable` after each test, and verify graph integrity statically with `assertDiGraphValid`:

```ts
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertDiGraphValid,
  createTestDi,
  overrideFactory,
  overrideValue,
  renderTile,
  useTestDiCleanup,
} from '@mosetta/testing';
import { CLOCK_TOKEN, GREETING_TOKEN, GreeterService, GREETER_TOKEN } from '../src/greeter';
import bannerTile from '../tiles/banner/banner.component';

describe('greeter DI graph', () => {
  useTestDiCleanup(afterEach);

  it('validates the full DI graph without instantiating services', () => {
    const testDi = createTestDi({
      services: [GreeterService],
      overrides: [
        overrideValue(GREETING_TOKEN, 'Welcome'),
        overrideFactory(CLOCK_TOKEN, () => () => 1700000000000),
      ],
    });

    assertDiGraphValid(testDi.di);
    expect(testDi.get(GREETER_TOKEN).format('Alice')).toBe('Welcome, Alice');
  });

  it('overrides DI tokens directly inside renderTile', async () => {
    const view = await renderTile(bannerTile, {
      diOverrides: [overrideValue(GREETING_TOKEN, 'Preview greeting')],
    });
    try {
      expect(view.text()).toContain('Preview greeting');
    } finally {
      await view.unmount();
    }
  });
});
```

## Running Tests in CI

Projects generated with `--ci github` or `--ci gitlab` run `vitest run` automatically before `mosetta build` and `mosetta push`, so broken tile renders, SQL queries, or authorization rules fail the pipeline before release.
