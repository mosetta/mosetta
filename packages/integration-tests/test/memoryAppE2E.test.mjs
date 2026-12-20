// End-to-end proof of a complete Mosetta app built AND executed 100% in RAM:
//   inline JS object -> buildInMemory() (OverlayMemoryFileSystem + WASM engines)
//   -> createMemoryDevRuntime() (MemoryFetcher + :memory: SQLite + in-RAM NodeWorkerLoader)
//   -> SSR HTML render + Zod-validated server action + SQLite persistence + strict CF ∩ VPS limits.
// ZERO fixture files on disk, ZERO temp directories, ZERO .sqlite files, ZERO TCP ports, ZERO workerd.
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import { createMemoryApp } from './harness/memoryApp.mjs';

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

describe('pure in-RAM build + runtime E2E (0 disk, 0 ports, 0 workerd)', () => {
  let app = null;

  beforeAll(async () => {
    app = await createMemoryApp(INLINE_APP_FILES, {
      brand: BRAND,
      version: VERSION,
      limits: { maxCpuMs: 5_000 },
    });
  }, COLD_BUILD_TIMEOUT);

  afterAll(async () => {
    await app?.close();
  });

  it('never creates the virtual project directory on disk', () => {
    expect(fs.existsSync(app.built.virtualRoot)).toBe(false);
    expect(app.built.files.has('public/index.json')).toBe(true);
    expect(app.built.files.has('private/index.json')).toBe(true);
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
  });

  it('still enforces strict CF ∩ VPS limits (process.env denial) inside pure in-RAM isolates', async () => {
    const res = await app.fetch(`/api/server-action/${COUNTER_SRV}/leakEnv`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).toContain('process.env.SECRET_KEY');
  });

  it('serves in-RAM S3 content and health ping without touching disk or TCP', async () => {
    expect((await app.fetch('/__mosetta_ping__')).status).toBe(204);
    const pageMeta = await app.fetch('/__mosetta_s3__/content/pages/home/page.json');
    expect(pageMeta.status).toBe(200);
    expect(await pageMeta.json()).toMatchObject({ scopeId: 'common', live: 1 });
  });
});

// Keep the default, diskless test independent of workerd. Only this extra run
// uses the Node-managed child and its temporary socket directory.
it.runIf(process.env.MOSETTA_WORKERD_BINARY || process.env.MOSETTA_WORKERD_SHA256)(
  'runs the same dev app through the shared workerd loader and the local DATABASE_TOKEN',
  async () => {
    const { createMosettaLoader } = await import('@mosetta/node-host');
    const loader = createMosettaLoader({
      processes: 1,
      cpuMs: 5000,
      debug: process.env.WORKERD_TEST_DEBUG === '1',
    });
    let runtime;
    try {
      vi.stubEnv('SECRET_KEY', 'only-visible-in-the-host');
      runtime = await createMemoryApp(INLINE_APP_FILES, { brand: BRAND, version: VERSION, loader });
      const html = await runtime.fetch('/');
      expect(await html.text()).toContain('data-ram-hello="yes"');
      const bump = (delta) => runtime.fetch(`/api/server-action/${COUNTER_SRV}/bump`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ delta }),
      });
      const bad = await bump('not-a-number');
      expect(bad.status).toBe(400);
      expect((await bad.json()).error.code).toBe('SERVER_ACTION_VALIDATION');
      expect(await (await bump(3)).json()).toEqual({ total: 3 });
      expect(await (await bump(4)).json()).toEqual({ total: 7 });
      const logs = await runtime.fetch('/__mosetta__/logs/recent?stage=action&name=action.ok');
      expect((await logs.json()).events).toHaveLength(2);
      // Native nodejs_compat exposes an empty guest environment. Host keys never cross the boundary.
      const env = await runtime.fetch(`/api/server-action/${COUNTER_SRV}/leakEnv`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      });
      expect(env.status).toBe(200);
      expect(await env.json()).toEqual({});
      expect(loader.snapshot()).toMatchObject({ starts: 1, active: 0, grants: 0 });
    } finally {
      vi.unstubAllEnvs();
      try { await runtime?.close(); } finally { await loader.dispose(); }
    }
    expect(loader.snapshot().workers).toEqual([]);
  },
  COLD_BUILD_TIMEOUT,
);
