// Fault-isolation proof: a page with a healthy module (hello) and a BROKEN
// one (missing artifact → 404). The safe loader resolves the broken one to { error } (no rejection),
// and the React error boundary renders the page fallback for that subtree only — the sibling and the
// app survive.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { staticBuild } from '../../cli/src/staticBuild.mjs';
import { JSDOM } from 'jsdom';
import { createTileLoader } from '@mosetta/runtime/tile-loader';
import { artifactKeyOf } from '../../build/src/moduleName.mjs';
import { createFileModuleLoader } from './harness/fileLoader.mjs';
import { mountRoot } from './harness/mountRoot.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');
const require = createRequire(import.meta.url);

const PKG = '@fixture/renderapp';
const APP = `${PKG}@0.0.1/main/component`;
const HELLO = `${PKG}@0.0.1/hello/component`;
const FALLBACK = `${PKG}@0.0.1/fallback/component`;
const MISSING = `${PKG}@0.0.1/missing/component`; // no such artifact → load fails

const page = {
  id: 'home',
  reference: APP,
  fallback: FALLBACK,
  settings: { versions: { shared: { react: { singleton: true }, 'react-dom': { singleton: true } } } },
  children: [
    { id: 'good', reference: HELLO, children: [] },
    { id: 'bad', reference: MISSING, children: [] },
  ],
};

describe('render resilience (broken module isolation)', () => {
  let outDir = '';
  let distro = '';
  let loader = null;
  let moduleLoader = null;

  beforeAll(async () => {
    // self-sufficient: build own dist into tmp (previously leaned on renderHeadless's dist — a
    // hidden inter-test dependency that breaks under concurrency and on a fresh clone)
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-dist-'));
    await staticBuild(root, { ...nodeBinding, outDir, log: () => {} });
    distro = path.join(outDir, 'public');

    const dom = new JSDOM(
      `<!doctype html><html><body><div id="root"></div>`
        + `<script id="pageContent" type="application/json">${JSON.stringify(page)}</script></body></html>`,
      { url: 'http://localhost/', pretendToBeVisual: true },
    );
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    if (!globalThis.MessageChannel) globalThis.MessageChannel = MessageChannel;

    const base = pathToFileURL(distro).href.replace(/\/?$/, '/');
    moduleLoader = createFileModuleLoader({ base, config: page.settings.versions });

    const moduleUrl = (ref) => pathToFileURL(path.join(distro, artifactKeyOf(ref))).href;
    loader = createTileLoader(moduleLoader, (ref) => moduleUrl(ref));
  }, COLD_BUILD_TIMEOUT);

  afterAll(() => {
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  it('safe loader: 404 → ILoadedTile.error, no rejection (Promise.all survives)', async () => {
    const refs = [APP, HELLO, MISSING, FALLBACK];
    // the KEY point: Promise.all over a 404 does NOT throw — the safe loader resolves it to { error }
    const results = await Promise.all(refs.map((ref) => loader.load(ref)));
    const missing = results.find((m) => m.reference === MISSING);
    expect(missing.error, 'broken module resolved to { error } (loader never rejects)').toBeTruthy();
    expect(loader.get(HELLO).module, 'healthy module resolved to { module }').toBeTruthy();
  });

  it('isolation: hello renders + broken module shows fallback; app intact', async () => {
    const HOLDER = '__mosettaModules__';
    globalThis[HOLDER] = { getModule: (ref) => loader.get(ref), loadModule: (ref) => loader.load(ref) };
    const rootEl = document.getElementById('root');
    rootEl.setAttribute('data-modules-holder', HOLDER);

    await mountRoot({ moduleLoader, loader, distro, rootEl, page });
    await new Promise((r) => setTimeout(r, 100));

    const html = rootEl.innerHTML;
    expect(html.includes('Hello from mosetta'), 'healthy sibling rendered').toBe(true);
    expect(html.includes(`fallback for ${PKG}/missing`), 'broken module isolated → fallback rendered for its subtree').toBe(true);
    expect(rootEl.innerHTML.length > 0, 'app did not crash').toBe(true);
  });
});
