// useServerAction v2 under PREACT (dual-runtime proof): the SAME behavior harness as
// hookClient, but react is aliased to preact/compat at bundle time — exactly how the future
// worker-SSR build will treat module code. Client matrix runs in jsdom on preact; the server-env
// scenario renders through preact-render-to-string (the actual SSR renderer target).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MessageChannel } from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));

const PREACT_ALIAS = {
  'react': 'preact/compat',
  'react-dom/client': 'preact/compat/client',
  'react-dom': 'preact/compat',
  'react/jsx-runtime': 'preact/jsx-runtime',
};

describe('useServerAction under preact (dual-runtime)', () => {
  let tmp = '';
  let dom = null;

  async function bundleHarness(entry, outName) {
    const result = await esbuild.build({
      entryPoints: [path.join(here, 'harness', entry)],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      write: false,
      absWorkingDir: path.join(here, '..'), // alias targets resolve from the package root, not the runner cwd
      alias: PREACT_ALIAS,
      tsconfigRaw: { compilerOptions: { experimentalDecorators: true, jsx: 'react-jsx' } },
    });
    const file = path.join(tmp, outName);
    fs.writeFileSync(file, result.outputFiles[0].text);
    return import(pathToFileURL(file).href);
  }

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'distrojs-hook-preact-'));
    dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'http://localhost/',
      pretendToBeVisual: true,
    });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    if (!globalThis.MessageChannel) globalThis.MessageChannel = MessageChannel;
  }, 120_000);

  afterAll(() => {
    // jsdom leaves live handles (rAF loop) that can keep the process alive — close the window
    dom?.window?.close();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('client matrix in jsdom: query, resolution, mutation, cache, cancellation', async () => {
    const { run } = await bundleHarness('hookHarness.tsx', 'client.mjs');
    await run(() => {});
  });

  it('server env (preact-render-to-string): per-hook stubs, suspense ignored, zero transport calls', async () => {
    const { renderServerScenario } = await bundleHarness('hookServerEntryPreact.tsx', 'server.mjs');
    const { html, transportCalls } = renderServerScenario();
    expect(html.includes('>loading<'), 'preact server: query renders the loading stub').toBe(true);
    expect(html, 'preact server: suspense flag ignored (no throw)').toMatch(/id="suspended"[^>]*>loading</);
    expect(html, 'preact server: manual renders the idle stub').toMatch(/id="mutation"[^>]*>idle</);
    expect(transportCalls, 'preact server: the transport is NEVER touched').toBe(0);
  });
});
