// Build once and exercise the same dev host contract with independent SQLite databases.
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import { resolveDevEngine } from '../../dev-runtime/src/dev-runtime.ts';
import { createTestApp } from './harness/testApp.mjs';
import { buildTestApp } from './harness/memoryApp.mjs';

const BRAND = 'ramdemo';
const VERSION = '0.0.1';
const MAIN_COMP = `${BRAND}@${VERSION}/main/component`;
const HELLO_COMP = `${BRAND}@${VERSION}/hello/component`;
const COUNTER_SRV = `${BRAND}@${VERSION}/counter/server`;

const INLINE_APP_FILES = {
  'tiles/main/main.component.tsx': `
import { defineRootComponentSide } from '@mosetta/react';
import { defaultReactRoot } from '@mosetta/react/start';
export default defineRootComponentSide(defaultReactRoot);
`,
  'tiles/main/main.script.tsx': `
import { startAndMount } from '@mosetta/react/start';
void startAndMount();
`,
  'tiles/hello/hello.component.tsx': `
import { defineComponentSide, useSettings } from '@mosetta/react';

interface IHelloSettings {
  readonly label?: string;
}

export default defineComponentSide<IHelloSettings>({
  Component() {
    const { label } = useSettings<IHelloSettings>();
    return <section data-ram-hello="yes"><h1>{label ?? 'default'}</h1></section>;
  },
  defaultSettings() {
    return { label: 'hello-default' };
  },
});
`,
  'tiles/counter/counter.server.ts': `
import { ServerActionToken } from '@mosetta/server-action/core';
import {
  DATABASE_TOKEN,
  defineServerSide,
  DiInject,
  DiServerAction,
  ServerAction,
} from '@mosetta/server-action/server';
import type { ICreateSchema, IDatabase, IServerActionPayload } from '@mosetta/server-action/server';

const bumpToken = new ServerActionToken<{ delta: number }, { total: number }>({ actionName: 'bump' });
const leakToken = new ServerActionToken<Record<string, never>, { secret: string | undefined }>({ actionName: 'leakEnv' });

const MIGRATIONS = [
  { name: '0001_ram_counter', sql: 'CREATE TABLE IF NOT EXISTS ram_counter (id INTEGER PRIMARY KEY, total INTEGER NOT NULL);' },
];

@DiServerAction(bumpToken)
class BumpAction extends ServerAction<{ delta: number }, { total: number }> {
  constructor(@DiInject(DATABASE_TOKEN) private readonly database: IDatabase) {
    super();
  }

  authorize() {
    return true;
  }

  async action({ input }: IServerActionPayload<{ delta: number }>) {
    await this.database.migrate(MIGRATIONS);
    const existing = await this.database.prepare('SELECT total FROM ram_counter WHERE id = 1').first<{ total: number }>();
    const next = (existing?.total ?? 0) + input.delta;
    await this.database
      .prepare('INSERT INTO ram_counter (id, total) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET total = excluded.total')
      .bind(next)
      .run();
    return { total: next };
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ delta: builder.number() });
  }
}

@DiServerAction(leakToken)
class LeakEnvAction extends ServerAction<Record<string, never>, { secret: string | undefined }> {
  authorize() {
    return true;
  }

  action() {
    return Promise.resolve({ secret: process.env.SECRET_KEY });
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }
}

export default defineServerSide({
  services: [BumpAction, LeakEnvAction],
});
`,
  'pages/home/page.json': JSON.stringify({
    scopeId: 'common',
    accessVersion: 1,
    live: 1,
    versions: { 1: 'published' },
  }),
  'pages/home/versions/1.json': JSON.stringify({
    id: 'home',
    reference: MAIN_COMP,
    pattern: '/',
    ssr: true,
    settings: {
      versions: {
        shared: {
          react: { singleton: true },
          'react-dom': { singleton: true },
          scheduler: { singleton: true },
          '@mosetta/di': { singleton: true },
          '@mosetta/runtime': { singleton: true },
        },
      },
    },
    children: [
      {
        id: 'hello-1',
        reference: HELLO_COMP,
        settings: { label: 'Built and rendered 100% in RAM' },
        children: [],
      },
    ],
  }),
};

const engines = resolveDevEngine('auto') === 'workerd' || process.env.MOSETTA_DEV_RUNTIME === 'workerd'
  ? ['node', 'workerd'] : ['node'];
let fixture;
beforeAll(async () => {
  fixture = await buildTestApp(INLINE_APP_FILES, { brand: BRAND, version: VERSION });
}, COLD_BUILD_TIMEOUT);

describe.each(engines)('in-memory app on %s', (isolate) => {
  let app;
  beforeAll(async () => {
    vi.stubEnv('SECRET_KEY', 'only-visible-in-the-host');
    app = await createTestApp({
      isolate, sql: 'sqlite', storage: 'memory',
      files: fixture.built.files,
      content: fixture.content,
      limits: { maxCpuMs: 5_000 },
    });
  }, COLD_BUILD_TIMEOUT);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await Promise.all([app?.close(), app?.close()]);
  });

  it('never creates the virtual project directory on disk', () => {
    expect(fs.existsSync(fixture.built.virtualRoot)).toBe(false);
    expect(fixture.built.files.has('public/index.json')).toBe(true);
    expect(fixture.built.files.has('private/index.json')).toBe(true);
  });

  it('renders an SSR page from the in-RAM build with node settings stamped into #root', async () => {
    const res = await app.fetch('/');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('data-ram-hello="yes"');
    expect(html).toContain('Built and rendered 100% in RAM');
    expect(html).toContain('"ssrRendered":true');
  });

  it('executes Zod-validated server actions backed by :memory: SQLite across requests', async () => {
    const bad = await app.fetch(`/api/server-action/${COUNTER_SRV}/bump`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ delta: 'not-a-number' }),
    });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.code).toBe('SERVER_ACTION_VALIDATION');

    const first = await app.fetch(`/api/server-action/${COUNTER_SRV}/bump`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ delta: 3 }),
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ total: 3 });

    const second = await app.fetch(`/api/server-action/${COUNTER_SRV}/bump`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ delta: 4 }),
    });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ total: 7 });
    const logs = await app.fetch('/__mosetta__/logs/recent?stage=action&name=action.ok');
    expect((await logs.json()).events).toHaveLength(2);
  });

  it('keeps the host environment private', async () => {
    const res = await app.fetch(`/api/server-action/${COUNTER_SRV}/leakEnv`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const text = await res.text();
    expect(text).not.toContain('only-visible-in-the-host');
    if (isolate === 'node') {
      expect(res.status).toBe(502);
      expect(text).toContain('process.env.SECRET_KEY');
    } else {
      expect(res.status).toBe(200);
      expect(JSON.parse(text)).toEqual({});
    }
  });

  it('serves in-RAM S3 content and health ping without touching disk or TCP', async () => {
    expect((await app.fetch('/__mosetta_ping__')).status).toBe(204);
    const pageMeta = await app.fetch('/__mosetta_s3__/content/pages/home/page.json');
    expect(pageMeta.status).toBe(200);
    expect(await pageMeta.json()).toMatchObject({ scopeId: 'common', live: 1 });
  });
});

it.runIf(engines.includes('workerd'))('releases native grants and leaves a borrowed loader to its owner', async () => {
  const { createMosettaLoader } = await import('@mosetta/node-host');
  const loader = createMosettaLoader({ processes: 1, cpuMs: 5000 });
  try {
    const app = await createTestApp({ loader, files: fixture.built.files, content: fixture.content });
    try {
      const result = await app.fetch(`/api/server-action/${COUNTER_SRV}/bump`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ delta: 1 }),
      });
      expect(await result.json()).toEqual({ total: 1 });
      expect(loader.snapshot()).toMatchObject({ starts: 1, active: 0, grants: 0 });
    } finally {
      await app.close();
    }
    expect(loader.snapshot().workers).toHaveLength(1);
  } finally {
    await loader.dispose();
  }
  expect(loader.snapshot().workers).toEqual([]);
});
