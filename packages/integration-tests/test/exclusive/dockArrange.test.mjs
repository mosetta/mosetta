// The dock's ARRANGE offer against REAL dockview in jsdom, with DUMB panels: the algorithm is
// pure layout mechanics, so no dev server and no content are involved — a page holding one dock
// whose working set (canvas/tree/palette/settings) is onDemand and whose only default tab is
// Pages, exactly the shape the workbench is moving to.
//   first visit   → only the default panel
//   arrange       → canvas beside the widest column; tree tabs the left column's TOP row,
//                   palette takes its BOTTOM, settings starts the right column; canvas active
//   re-arrange    → existing panels are activated, not duplicated
//   conflict rule → a companion sharing the PRIMARY's group is left inactive (it would cover it)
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
const STORAGE_KEY = 'distrojs-ui:arrange-e2e';

describe('dock arrange (the offered left/center/right arrangement)', () => {
  // the same panel roles the workbench declares — content does not matter, the layout does
  const page = {
    id: 'arrangepage',
    reference: ROOT_REF,
    pattern: '/arrange',
    children: [{
      id: 'dock-1',
      reference: DOCK_REF,
      settings: {
        storageKey: 'arrange-e2e',
        panels: [
          { slot: 'canvas', title: 'Canvas', dock: 'center', onDemand: true },
          { slot: 'tree', title: 'Tree', dock: 'left', onDemand: true },
          { slot: 'palette', title: 'Palette', dock: 'left', onDemand: true },
          { slot: 'settings', title: 'Settings', dock: 'right', onDemand: true },
          { slot: 'pages', title: 'Pages', dock: 'bottom' },
        ],
      },
      children: [],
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

  const tabs = () => [...rootEl.querySelectorAll('.dv-tab')].map((t) => t.textContent);
  const tabOf = (title) => [...rootEl.querySelectorAll('.dv-tab')].find((t) => t.textContent === title);
  const isActiveTab = (title) => tabOf(title)?.classList.contains('dv-active-tab') === true;
  const isActiveGroup = (title) => tabOf(title)?.closest('.dv-groupview')?.classList.contains('dv-active-group') === true;

  const arrange = (detail) => dom.window.dispatchEvent(new dom.window.CustomEvent('distrojs-ui:dock-arrange', { detail }));
  const focus = (slot) => dom.window.dispatchEvent(new dom.window.CustomEvent('distrojs-ui:dock-focus', { detail: { slot } }));

  // the persisted layout is the honest structural witness (DOM pixels are all 0×0 in jsdom)
  const storedColumns = () => {
    const json = JSON.parse(dom.window.localStorage.getItem(STORAGE_KEY));
    const leavesOf = (n) => (n.type === 'leaf' ? [n] : n.data.flatMap(leavesOf));
    const grid = json.grid;
    if (grid.root.type === 'leaf' || grid.orientation !== 'HORIZONTAL') return [leavesOf(grid.root)];
    return grid.root.data.map(leavesOf);
  };

  beforeAll(async () => {
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: 'http://localhost/arrange',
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
    await Promise.all([ROOT_REF, DOCK_REF].map((ref) => loader.load(ref)));

    globalThis[HOLDER] = { getModule: (ref) => loader.get(ref), loadModule: (ref) => loader.load(ref) };
    rootEl = globalThis.document.getElementById('root');
    rootEl.setAttribute('data-modules-holder', HOLDER);
    await mountRoot({ loader, distro, rootEl, page });
  }, 120_000);

  // NO global teardown: react's scheduler keeps flushing after the file ends, and tearing the
  // window from under it turns every late tick into an uncaught error. The next exclusive file
  // installs its own realm over these globals anyway — exactly what the sibling suites do.

  it('first visit: only the default panel — the working set is onDemand', async () => {
    await until('the dock mounted its default layout', () => tabs().length > 0);
    expect(tabs(), 'one tab: the panels marked onDemand wait to be asked for').toEqual(['Pages']);
  });

  it('arrange: canvas beside the widest, tree top-left, palette bottom-left, settings right', async () => {
    arrange({ primary: 'canvas', companions: ['tree', 'palette', 'settings'] });
    await until('the working set appeared', () => ['Canvas', 'Tree', 'Palette', 'Settings'].every((t) => tabs().includes(t)));

    const columns = storedColumns();
    expect(columns.length, 'three columns: left (pages+tree/palette), center (canvas), right (settings)').toBe(3);
    const [left, center, right] = columns;
    expect(left.length, 'the left column has two rows').toBe(2);
    expect(left[0].data.views, 'the TOP row: pages with tree tabbed over it').toEqual(['pages', 'tree']);
    expect(left[1].data.views, 'the BOTTOM row: the palette alone').toEqual(['palette']);
    expect(center.flatMap((l) => l.data.views), 'the canvas is a NEIGHBOUR group, not a tab over pages').toEqual(['canvas']);
    expect(right.flatMap((l) => l.data.views), 'settings started the right column').toEqual(['settings']);

    expect(isActiveTab('Tree'), 'tree is the visible tab of its row').toBe(true);
    expect(isActiveGroup('Canvas'), 'and the canvas ends up the ACTIVE group').toBe(true);
  });

  it('re-arrange activates what exists instead of duplicating it', async () => {
    focus('pages');
    await until('the user wandered off to pages', () => isActiveTab('Pages'));

    arrange({ primary: 'canvas', companions: ['tree', 'palette', 'settings'] });
    await until('the offer brought tree back forward', () => isActiveTab('Tree'));
    expect(tabs().filter((t) => t === 'Canvas').length, 'no second canvas').toBe(1);
    expect(isActiveGroup('Canvas'), 'the canvas is active again').toBe(true);
  });

  it('a companion sharing the primary group stays back — activating it would cover the primary', async () => {
    // pages and tree share the top-left group: arranging AROUND pages must not flip tree forward
    arrange({ primary: 'pages', companions: ['tree'] });
    await until('pages ends active', () => isActiveTab('Pages'));
    expect(isActiveTab('Tree'), 'tree was not activated over its own primary').toBe(false);
  });
});
