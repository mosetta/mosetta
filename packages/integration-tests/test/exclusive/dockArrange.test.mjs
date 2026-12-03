// The dock's ARRANGE offer against REAL dockview in jsdom, with DUMB panels: the algorithm is
// pure layout mechanics, so no dev server and no content are involved — a page holding one dock
// whose working set (canvas/tree/palette/settings) is onDemand and whose only default tab is
// Pages, exactly the shape the workbench is moving to.
//   first visit   → only the default panel
//   arrange       → canvas beside the widest column; tree tabs the left column's TOP row,
//                   palette takes its BOTTOM, settings starts the right column; canvas active
//   re-arrange    → existing panels are activated, not duplicated
//   conflict rule → a companion sharing the PRIMARY's group is left inactive (it would cover it)
import { COLD_BUILD_TIMEOUT } from '../harness/coldBuild.mjs';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTileLoader } from '@mosetta/runtime/tile-loader';
import { artifactKeyOf } from '../../../build/src/moduleName.mjs';
import { staticBuild } from '../../../cli/src/staticBuild.mjs';
import { nodeBinding } from '../harness/buildBinding.mjs';
import { createFileModuleLoader } from '../harness/fileLoader.mjs';
import { DockArrangementCodec } from '@mosetta/ui';
import { KIT_VERSION } from '../harness/editorVersion.mjs';
import { mountRoot } from '../harness/mountRoot.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', 'fixtures', 'editorapp');
const require = createRequire(import.meta.url);
const HOLDER = '__mosettaModules__';

const ROOT_REF = '@fixture/editorapp@0.0.1/main/component';
const DOCK_REF = `@mosetta/ui-kit-react@${KIT_VERSION}/dock/component`;
const TEXT_REF = `@mosetta/ui-kit-react@${KIT_VERSION}/text/component`;
const PARAM = 'arrange-e2e';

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
        // panels point at AUTHORED children by id; a missing child renders an empty panel —
        // the arrangement mechanics under test do not care what the tabs hold
        panels: [
          { id: 'canvas', child: 'c-canvas', title: 'Canvas', dock: 'center', onDemand: true },
          { id: 'tree', child: 'c-tree', title: 'Tree', dock: 'left', onDemand: true },
          { id: 'palette', child: 'c-palette', title: 'Palette', dock: 'left', onDemand: true },
          { id: 'settings', child: 'c-settings', title: 'Settings', dock: 'right', onDemand: true },
          { id: 'pages', child: 'c-pages', title: 'Pages', dock: 'bottom' },
        ],
        emptyChild: 'void-note',
      },
      children: [{
        id: 'void-note',
        reference: TEXT_REF,
        settings: { text: 'nothing open here' },
        children: [],
      }],
    }],
  };

  let dom = null;
  let rootEl = null;
  let outDir = '';
  let distro = '';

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

  const arrange = (detail) => dom.window.dispatchEvent(new dom.window.CustomEvent('mosetta-ui:dock-arrange', { detail }));
  const focus = (slot) => dom.window.dispatchEvent(new dom.window.CustomEvent('mosetta-ui:dock-focus', { detail: { slot } }));

  // the ADDRESS-recorded layout is the honest structural witness (DOM pixels are all 0×0 in
  // jsdom, while dockview's serialized sizes — and so the recorded percents — stay honest);
  // the write is debounced, so callers poll via until() before judging
  const storedTree = () => DockArrangementCodec.parse(new dom.window.URLSearchParams(dom.window.location.search).get(PARAM));
  const storedColumns = () => {
    const tree = storedTree();
    if (!tree) return [];
    const leavesOf = (node) => (node.kind === 'group' ? [node.tabs.map((tab) => tab.id)] : node.items.flatMap(leavesOf));
    if (!tree.horizontal) return [tree.items.flatMap(leavesOf)];
    return tree.items.map(leavesOf);
  };

  beforeAll(async () => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-dock-arrange-'));
    distro = path.join(outDir, 'public');
    await staticBuild(root, { ...nodeBinding, outDir, log: () => {} });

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

    const moduleLoader = createFileModuleLoader({ base: pathToFileURL(distro).href.replace(/\/?$/, '/') });

    const loader = createTileLoader(moduleLoader, (ref) => pathToFileURL(path.join(distro, artifactKeyOf(ref))).href);
    await Promise.all([ROOT_REF, DOCK_REF, TEXT_REF].map((ref) => loader.load(ref)));

    globalThis[HOLDER] = { getModule: (ref) => loader.get(ref), loadModule: (ref) => loader.load(ref) };
    rootEl = globalThis.document.getElementById('root');
    rootEl.setAttribute('data-modules-holder', HOLDER);
    await mountRoot({ moduleLoader, loader, distro, rootEl, page });
  }, COLD_BUILD_TIMEOUT);

  afterAll(() => {
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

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

    await until('the address recorded three columns', () => storedColumns().length === 3);
    const columns = storedColumns();
    const [left, center, right] = columns;
    expect(left.length, 'the left column has two rows').toBe(2);
    expect(left[0], 'the TOP row: pages with tree tabbed over it').toEqual(['pages', 'tree']);
    expect(left[1], 'the BOTTOM row: the palette alone').toEqual(['palette']);
    expect(center.flat(), 'the canvas is a NEIGHBOUR group, not a tab over pages').toEqual(['canvas']);
    expect(right.flat(), 'settings started the right column').toEqual(['settings']);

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

  const closeTab = async (title) => {
    tabOf(title).querySelector('.dv-default-tab-action')
      .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await until(`${title} closed`, () => tabOf(title) === undefined);
  };

  it('the offer regrows the full layout from a pages-only remnant, nesting and all', async () => {
    // closing panels leaves a NESTED serialized grid behind — the arrangement must judge
    // neighbourhood by geometry (shared edges), not by top-level branches: judged by branches,
    // the canvas lands inside the remnant's column and every companion misplaces after it
    for (const title of ['Tree', 'Palette', 'Settings', 'Canvas']) await closeTab(title);
    expect(tabs(), 'only pages is left standing').toEqual(['Pages']);

    arrange({ primary: 'canvas', companions: ['tree', 'palette', 'settings'] });
    await until('the working set came back', () => ['Canvas', 'Tree', 'Palette', 'Settings'].every((t) => tabs().includes(t)));

    // geometric truth from the ADDRESS-recorded grid: rectangles per group, whatever the
    // nesting — percents of each branch, items without one splitting the remainder equally
    await until('the address recorded the regrown set', () =>
      ['canvas', 'tree', 'palette', 'settings', 'pages'].every((id) => storedColumns().flat(2).includes(id)));
    const boxes = [];
    const walk = (nodes, x, y, width, height, horizontal) => {
      const declared = nodes.map((n) => n.sizePercent).filter((v) => v !== undefined);
      const claimed = declared.reduce((sum, v) => sum + v, 0);
      const loose = nodes.length - declared.length;
      const fallback = loose > 0 ? Math.max(0, 100 - claimed) / loose : 0;
      let offset = 0;
      for (const node of nodes) {
        const extent = (horizontal ? width : height) * ((node.sizePercent ?? fallback) / 100);
        const [nx, ny] = horizontal ? [x + offset, y] : [x, y + offset];
        const [w, h] = horizontal ? [extent, height] : [width, extent];
        if (node.kind === 'group') boxes.push({ views: node.tabs.map((tab) => tab.id), x: nx, y: ny, width: w, height: h });
        else walk(node.items, nx, ny, w, h, !horizontal);
        offset += extent;
      }
    };
    const tree = storedTree();
    walk(tree.items, 0, 0, 100, 100, tree.horizontal);
    const boxOf = (view) => boxes.find((b) => b.views.includes(view));
    expect(boxOf('tree').views, 'tree tabs the pages group — the top of the left strip').toContain('pages');
    expect(boxOf('canvas').x, 'the canvas is a neighbour to the RIGHT of pages').toBeGreaterThan(boxOf('pages').x);
    expect(boxOf('palette').x, 'the palette stays in the left strip').toBe(boxOf('pages').x);
    expect(boxOf('palette').y, 'below the pages/tree row').toBeGreaterThan(boxOf('pages').y);
    expect(boxOf('settings').x, 'settings to the right of the canvas').toBeGreaterThan(boxOf('canvas').x);
  });

  it('closing the LAST tab shows the empty slot — a way back, not a dead end', async () => {
    for (const title of [...tabs()]) await closeTab(title);
    await until('the empty state took the grid\'s place', () => rootEl.querySelector('[data-test-id="dock-empty"]') !== null);
    expect(rootEl.innerHTML.includes('nothing open here'), 'the empty slot children render in it').toBe(true);

    // the way back is the ordinary focus mechanics (the workbench puts a Pages button here)
    focus('pages');
    await until('pages came back', () => tabOf('Pages') !== undefined);
    await until('the empty state left with the void', () => rootEl.querySelector('[data-test-id="dock-empty"]') === null);
  });
});
