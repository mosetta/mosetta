# `@mosetta/testing`

Lightweight testing utilities for Mosetta React tiles and `ServerAction` modules.

## Features

- **`renderTile(tile, options)`**: Mounts a `defineComponentSide` tile inside a real `BlueprintRoot` and DI container with custom settings, nested child tiles, route parameters, preview mode, typed `diOverrides`, and controlled `useServerAction` responses (or a live `ServerAction` module).
- **`createTestDi(options)` & `assertDiGraphValid(container)`**: Builds isolated DI test containers (or clones registrations from a base container without sharing mutable instances) with typed `overrideValue` / `overrideFactory` / `overrideMultiValues` / `overrideMultiFactory`, automatic disposal via `useTestDiCleanup(afterEach)` or `Symbol.dispose`, and static dependency-graph validation without instantiation.
- **`createActionTestEnv(serverSide, options)` / `invokeAction(...)`**: Executes real `ServerAction` modules through the full Zod `createSchema()`, `authorize()`, `SECRETS_TOKEN`, `BLOCK_TOKEN`, `CALLER_TOKEN`, and `DATABASE_TOKEN` pipeline.
- **`SqliteMemoryDatabase` / `createMemoryDatabase()`**: Isolated per-test in-memory SQLite database using the same `@mosetta/sql/sqlite` adapter as the local server on Node.js 22.18+. It supports trigger migrations, `RETURNING`, foreign keys, and transactional `batch()`. The `raw` handle refers to the same `DatabaseSync` connection. Close the test database once through `close()` or `Symbol.dispose`.

## Quick Example

```ts
import { describe, expect, it } from 'vitest';
import { createActionTestEnv, renderTile } from '@mosetta/testing';
import counterTile from '../tiles/counter/counter.component';
import counterServer from '../tiles/counter/counter.server';
import { bumpCountToken, readCountToken } from '../tiles/counter/counterCommon';

describe('counter', () => {
  it('renders and increments via mocked actions', async () => {
    const view = await renderTile(counterTile, {
      settings: { label: 'Clicks', counterKey: 'home' },
      actions: {
        read: () => ({ key: 'home', count: 1 }),
        bump: () => ({ key: 'home', count: 2 }),
      },
    });
    try {
      expect(view.text()).toContain('Clicks');
      await view.click('button');
      expect(view.text()).toContain('2');
    } finally {
      await view.unmount();
    }
  });

  it('persists counts in in-memory SQLite', async () => {
    const env = await createActionTestEnv(counterServer);
    try {
      const bumped = await env.invoke(bumpCountToken, { key: 'home', step: 3 });
      expect(bumped.data).toEqual({ key: 'home', count: 3 });
      const read = await env.invoke(readCountToken, { key: 'home' });
      expect(read.data).toEqual({ key: 'home', count: 3 });
    } finally {
      env.dispose();
    }
  });
});
```

## DI Fixtures & Static Graph Validation

```ts
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertDiGraphValid,
  createTestDi,
  overrideFactory,
  overrideValue,
  useTestDiCleanup,
} from '@mosetta/testing';
import { API_URL_TOKEN, ApiClient, CLIENT_TOKEN } from '../src/client';

describe('ApiClient DI graph', () => {
  useTestDiCleanup(afterEach);

  it('overrides tokens cleanly and validates the graph without instantiating services', () => {
    const testDi = createTestDi({
      services: [ApiClient],
      overrides: [
        overrideValue(API_URL_TOKEN, 'https://mock.local'),
      ],
    });

    assertDiGraphValid(testDi.di);
    expect(testDi.get(CLIENT_TOKEN).apiUrl).toBe('https://mock.local');
  });
});
```
