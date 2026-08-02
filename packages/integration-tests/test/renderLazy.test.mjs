// Lazy/dynamic load proof: a module that is NOT preloaded is fetched on demand when its
// node renders — useModule suspends (throws the loader promise), <Suspense> shows its fallback, and
// after the safe loader settles the subtree re-renders with the module. Same mechanism the editor
// would use to add a component at runtime.
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { JSDOM } from 'jsdom';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { staticBuild } from '../../cli/src/staticBuild.mjs';
import { installResolver } from '@distrojs/runtime/resolver';
import { createModuleLoader } from '@distrojs/runtime/module-loader';
import { mountRoot } from './harness/mountRoot.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');
const require = createRequire(import.meta.url);

const NS = 'renderfx';
const APP = `_ns_${NS}_t_component_n_main_v_0_0_1`;
const HELLO = `_ns_${NS}_t_component_n_hello_v_0_0_1`;
const FALLBACK = `_ns_${NS}_t_component_n_fallback_v_0_0_1`;

const page = {
  id: 'home',
  reference: APP,
  fallback: FALLBACK,
  settings: { versions: { shared: { react: { singleton: true }, 'react-dom': { singleton: true } } } },
  children: [{ id: 'h', reference: HELLO, lazy: true, children: [] }],
};

describe('lazy dynamic module loading', () => {
  let outDir = '';
  let distro = '';
  let dom = null;
  let loader = null;

  beforeAll(async () => {
    // self-sufficient: build own dist into tmp (previously leaned on renderHeadless's dist — a
    // hidden inter-test dependency that breaks under concurrency and on a fresh clone)
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'distrojs-dist-'));
    await staticBuild(root, { ...nodeBinding, outDir, log: () => {} });
    distro = path.join(outDir, 'public');

    dom = new JSDOM(
      `<!doctype html><html><body><div id="root"></div>`
        + `<script id="pageContent" type="application/json">${JSON.stringify(page)}</script></body></html>`,
      { url: 'http://localhost/', pretendToBeVisual: true },
    );
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    if (!globalThis.MessageChannel) globalThis.MessageChannel = MessageChannel;

    require('systemjs/dist/system-node.cjs');
    require('systemjs/dist/extras/named-register.js'); // artifacts are NAMED registers (SSR stage 1)
    const System = globalThis.System;
    const base = pathToFileURL(distro).href.replace(/\/?$/, '/');
    installResolver(System, { base, config: page.settings.versions });

    const moduleUrl = (ref) => pathToFileURL(path.join(distro, 'modules', ref, `${ref}.js`)).href;
    loader = createModuleLoader(System, (ref) => moduleUrl(ref));
  }, 120_000);

  afterAll(() => {
    dom?.window?.close();
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  it('preloads only app + fallback — hello stays unloaded', async () => {
    // preload ONLY app + fallback — hello is NOT preloaded (must be lazy-loaded on render)
    await Promise.all([APP, FALLBACK].map((ref) => loader.load(ref)));
    expect(loader.get(HELLO), 'hello is NOT preloaded').toBeUndefined();
  });

  it('lazy load: hello suspends, loads on render via the holder, then renders', async () => {
    const loadCalls = [];
    const HOLDER = '__distrojsModules__';
    globalThis[HOLDER] = {
      getModule: (ref) => loader.get(ref),
      loadModule: (ref) => { loadCalls.push(ref); return loader.load(ref); },
    };

    const rootEl = document.getElementById('root');
    rootEl.setAttribute('data-modules-holder', HOLDER);
    await mountRoot({ loader, distro, rootEl, page });

    // let the lazy load settle + the Suspense retry flush (headless: pump a few macrotasks)
    for (let i = 0; i < 20 && !rootEl.innerHTML.includes('Hello from distrojs'); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }

    const html = rootEl.innerHTML;
    expect(loadCalls.includes(HELLO), 'hello was lazy-loaded on demand via holder.loadModule (Suspense path)').toBe(true);
    expect(html.includes('Hello from distrojs'), 'hello rendered after lazy load').toBe(true);
  });
});
