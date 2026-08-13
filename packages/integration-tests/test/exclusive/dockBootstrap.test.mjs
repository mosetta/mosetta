// The BOOTSTRAP chain: a page holding nothing but a dock and the blank-tab block winds itself up
// by clicks — no authored panels at all. The empty content (workbenchEmpty) reads its situation
// from the DI (overlay vs blank tab), derives the pages panel's reference from its OWN, and asks
// the dock to open it as a COMPONENT tab; the opened reference rides the address bar's compact
// arrangement parameter, so a reload brings the same components back. No dev server: the pages
// panel fails its fetch gracefully — the chain mechanics are what is pinned here.
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { beforeAll, describe, expect, it } from 'vitest';
import { installResolver } from '@distrojs/runtime/resolver';
import { createModuleLoader } from '@distrojs/runtime/module-loader';
import { mountRoot } from '../harness/mountRoot.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..', '..', '..', 'apps', 'online-store');
const distro = path.join(root, 'dist', 'public');
const require = createRequire(import.meta.url);
const HOLDER = '__distrojsModules__';

const ROOT_REF = '_ns_online-store_t_component_n_main_v_0_0_1';
const DOCK_REF = '_ns_distrojs-ui_t_component_n_dock_v_0_0_1';
const EMPTY_REF = '_ns_distrojs-editor_t_component_n_workbenchEmpty_v_0_0_1';
const PAGES_REF = '_ns_distrojs-editor_t_component_n_pagesPanel_v_0_0_1';
const PARAM = 'bootstrap-e2e';

describe('dock bootstrap (a dock + a blank block wind up the workbench)', () => {
  const page = {
    id: 'bootstrappage',
    reference: ROOT_REF,
    pattern: '/bootstrap',
    children: [{
      id: 'dock-1',
      reference: DOCK_REF,
      settings: { storageKey: 'bootstrap-e2e', panels: [], emptyChild: 'b-empty' },
      children: [{ id: 'b-empty', reference: EMPTY_REF, settings: {}, children: [] }],
    }],
  };

  let dom = null;
  let rootEl = null;

  async function until(what, cond, timeoutMs = 15000) {
    const startedAt = Date.now();
    while (!cond()) {
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(`TIMEOUT: ${what}\n--- innerHTML ---\n${rootEl.innerHTML}`);
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  const q = (sel) => rootEl.querySelector(sel);
  const tabs = () => [...rootEl.querySelectorAll('.dv-tab')].map((t) => t.textContent);

  beforeAll(async () => {
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: 'http://localhost/bootstrap',
      pretendToBeVisual: true,
    });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    if (!globalThis.MessageChannel) globalThis.MessageChannel = MessageChannel;
    class ResizeObserverShim { observe() {} unobserve() {} disconnect() {} }
    globalThis.ResizeObserver = ResizeObserverShim;
    dom.window.ResizeObserver = ResizeObserverShim;

    require('systemjs/dist/system-node.cjs');
    require('systemjs/dist/extras/named-register.js');
    const System = globalThis.System;
    installResolver(System, { base: pathToFileURL(distro).href.replace(/\/?$/, '/') });

    const loader = createModuleLoader(System, (ref) => pathToFileURL(path.join(distro, 'modules', ref, `${ref}.js`)).href);
    // ONLY the authored refs are preloaded — the pages panel must arrive through the dock's
    // open-by-reference (the renderer suspends on the holder's loadModule)
    await Promise.all([ROOT_REF, DOCK_REF, EMPTY_REF].map((ref) => loader.load(ref)));

    globalThis[HOLDER] = { getModule: (ref) => loader.get(ref), loadModule: (ref) => loader.load(ref) };
    rootEl = globalThis.document.getElementById('root');
    rootEl.setAttribute('data-modules-holder', HOLDER);
    await mountRoot({ loader, distro, rootEl, page });
  }, 120_000);

  it('an authored-panel-less dock opens EMPTY, and the blank block reads its situation from DI', async () => {
    await until('the empty overlay took the grid\'s place', () => q('[data-test-id="dock-empty"]') !== null);
    expect(tabs(), 'no tabs — nothing was authored open').toEqual([]);
    expect(q('[data-test-id="workbench-empty"]')?.getAttribute('data-empty-context'),
      'the block knows it covers the WHOLE dock (no DockTab in scope)').toBe('dock');
  });

  it('the Pages click opens the pages panel BY REFERENCE — no authored panel to fall back to', async () => {
    q('[data-test-id="workbench-empty-pages-button"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await until('a Pages tab appeared', () => tabs().includes('Pages'));
    await until('and the empty overlay left with the void', () => q('[data-test-id="dock-empty"]') === null);
    // the component itself arrived through the holder (no dev server: its fetch fails GRACEFULLY)
    await until('the pages panel rendered its own words', () => rootEl.innerHTML.includes('pages failed')
      || rootEl.innerHTML.includes('Loading pages'));
  });

  it('the opened reference persists in the ADDRESS — a reload would bring the same component back', async () => {
    const paramOf = () => new dom.window.URLSearchParams(dom.window.location.search).get(PARAM);
    await until('the address recorded the dynamic tab', () => paramOf() !== null);
    // the whole story in one readable string: the component tab (ordinal 1, so ?canvas=-style
    // parameters can keep keying on `component:1`) and the reference dictionary after `;`
    expect(paramOf(), 'the ordinal and the reference, verbatim').toBe(`1*0;${PAGES_REF}`);
  });
});
