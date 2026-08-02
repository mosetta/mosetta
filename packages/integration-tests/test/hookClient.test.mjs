// useServerAction v2 under REACT: the full behavior matrix in jsdom with a fake transport —
// query dedupe/caching, suspense opt-in, error/void results, manual mutations, tag invalidation with
// stale-while-refetch — plus the server-env stub render through react-dom/server.
// The preact twin (hookPreact) runs the SAME harness aliased to preact/compat.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MessageChannel } from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));

// Pin ONE react copy for the whole bundle: nohoist gives every workspace package its own physical
// react (di-client's copy vs the harness's copy = "Invalid hook call"), so every react-ish import is
// aliased to the cli's copy by absolute path. Longest alias key wins in esbuild.
const R = fs.realpathSync(path.join(here, '..', 'node_modules'));
const REACT_ALIAS = {
  'react/jsx-runtime': path.join(R, 'react', 'jsx-runtime.js'),
  'react-dom/client': path.join(R, 'react-dom', 'client.js'),
  'react-dom/server': path.join(R, 'react-dom', 'server.browser.js'),
  'react-dom': path.join(R, 'react-dom'),
  'react': path.join(R, 'react'),
  'scheduler': path.join(R, 'scheduler'),
};

describe('useServerAction under react', () => {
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
      alias: REACT_ALIAS,
      tsconfigRaw: { compilerOptions: { experimentalDecorators: true, jsx: 'react-jsx' } },
    });
    const file = path.join(tmp, outName);
    fs.writeFileSync(file, result.outputFiles[0].text);
    return import(pathToFileURL(file).href);
  }

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'distrojs-hook-react-'));
    dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'http://localhost/',
      pretendToBeVisual: true,
    });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    if (!globalThis.MessageChannel) globalThis.MessageChannel = MessageChannel;
  }, 120_000);

  afterAll(() => {
    // react's scheduler + jsdom leave live handles (MessageChannel port / rAF loop) that keep the
    // process alive after a green run — close the window
    dom?.window?.close();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('client matrix in jsdom: query, resolution, mutation, cache, cancellation', async () => {
    const { run } = await bundleHarness('hookHarness.tsx', 'client.mjs');
    await run(() => {});
  });

  it('server env (react-dom/server): per-hook stubs, suspense ignored, zero transport calls', async () => {
    const { renderServerScenario } = await bundleHarness('hookServerEntryReact.tsx', 'server.mjs');
    const { html, transportCalls } = renderServerScenario();
    expect(html.includes('>loading<'), 'server env: query renders the loading stub').toBe(true);
    expect(html, 'server env: suspense flag ignored (no throw, plain stub)').toMatch(/id="suspended"[^>]*>loading</);
    expect(html, 'server env: manual renders the idle stub').toMatch(/id="mutation"[^>]*>idle</);
    expect(transportCalls, 'server env: the transport is NEVER touched').toBe(0);
  });
});
