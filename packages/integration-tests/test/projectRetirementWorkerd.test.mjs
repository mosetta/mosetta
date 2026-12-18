import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { freePort } from './harness/freePort.mjs';
import { killWorkerd, resolveWorkerdBin, spawnWorkerd, writeWorkerdConfig } from './harness/workerd.mjs';

let application;
let config;
let child;
let port;

beforeAll(async () => {
  application = await fs.mkdtemp(path.join(os.tmpdir(), 'mosetta-project-retirement-'));
  await Promise.all(['pages', 'prefabs', 'media', '.mosetta'].map((name) => fs.mkdir(path.join(application, name))));
  const bundle = await esbuild.build({
    entryPoints: [fileURLToPath(new URL('./fixtures/project-retirement-worker.mjs', import.meta.url))],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    external: ['cloudflare:workers'],
    write: false,
  });
  port = await freePort();
  config = writeWorkerdConfig({
    workerCode: bundle.outputFiles[0].text,
    providerOrigin: `http://127.0.0.1:${port}`,
    appRoot: application,
    staticDir: application,
    port,
  });
  child = await spawnWorkerd({ binPath: resolveWorkerdBin(), configPath: config.configPath, port });
}, 25_000);

afterAll(async () => {
  await killWorkerd(child);
  await Promise.all([application, config?.dir].filter(Boolean).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

it('upgrades an existing registry and retires only the authorized project in native SQLite', async () => {
  const response = await fetch(`http://127.0.0.1:${port}/test`, { signal: AbortSignal.timeout(10_000) });
  const body = await response.text();
  expect(response.status, body).toBe(200);
  expect(JSON.parse(body), body).toMatchObject({
    upgraded: expect.arrayContaining(['0007_project_retirement_guard', '0021_project_purge']),
    repeatedUpgrade: [],
    stale: { ok: false, code: 'CONFLICT' },
    humanRefusal: 'IDENTITY_UNAVAILABLE',
    rolledBack: [['active', 1]],
    published: { ok: true, receipt: { projectId: 'retirement-fixture', repeated: false } },
    retained: { projectId: 'retirement-fixture', repeated: true },
    projects: [['retirement-fixture', 'deleted'], ['unrelated', 'active']],
    catalogues: [['retirement-fixture', 3], ['unrelated', 1]],
  });
}, 15_000);
