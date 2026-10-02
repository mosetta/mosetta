// The FULL editing loop through the dock workbench, in a browser-like env:
//   + draft  → createPageDraft opens the session (auto-open with the returned doc)
//   insert   → a "+" opens the block picker; a pick loads the module, SEEDS defaultSettings(), node lands
//              in the tree (root = insertion target), selected
//   preview  → canvas renders the draft with the REAL ModuleTreeNodeRenderer (seeded text visible)
//   settings → the canvas popover hosts the node's `.editor.tsx` form (loaded through the protocol);
//              typing updates the session draft → canvas re-renders live
//   save     → savePageDraft writes the DRAFT revision to the provider's disk
//   publish  → pagesPanel flips the revision live (meta on disk)
// All content IO hits an ISOLATED tmp contentRoot — the repo's pages are never touched.
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import assert from 'node:assert';
import { JSDOM } from 'jsdom';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDev } from '../../../cli/src/dev.mjs';
import { installResolver } from '@mosetta/runtime/resolver';
import { createModuleLoader } from '@mosetta/runtime/module-loader';
import { freePort } from '../harness/freePort.mjs';
import { mountRoot } from '../harness/mountRoot.mjs';
import { nodeBinding } from '../harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', 'fixtures', 'editorapp');
const distro = path.join(root, 'dist', 'public');
const require = createRequire(import.meta.url);
const HEADING = '_ns_mosetta-ui_t_component_n_heading_v_0_0_1';
const TEXT = '_ns_mosetta-ui_t_component_n_text_v_0_0_1';
const HOLDER = '__mosettaModules__';

describe('workbench e2e (draft → insert → configure → preview → autosave → publish)', () => {
  let contentRoot = '';
  let dev = null;
  let dom = null;
  let rootEl = null;
  let page = null;
  let loader = null;
  let draftFile = '';
  let draftId = '';
  let otherId = '';
  const agentCommands = [];
  let agentPort = null;

  async function until(what, cond, timeoutMs = 15000) {
    const startedAt = Date.now();
    while (!cond()) {
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(`TIMEOUT: ${what}\n--- innerHTML ---\n${rootEl.innerHTML}`);
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  function click(el) {
    el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  }

  function q(sel) {
    return rootEl.querySelector(sel);
  }

  /**
   * The redesigned pages panel shows ROUTES; drafts and revisions live behind a click on the
   * route row. The panel remounts every time the dock brings it forward (only the active tab
   * renders), so the expansion has to be redone whenever a test returns to the panel.
   */
  async function expandRoute(name) {
    await until(`route ${name} is listed`, () => q(`[data-page="${name}"]`) !== null);
    if (!q(`[data-page="${name}"] [data-test-id="pages-expander"]`)) {
      click(q(`[data-page="${name}"] button[aria-expanded]`));
    }
    await until(`route ${name} expanded`, () => q(`[data-page="${name}"] [data-test-id="pages-expander"]`) !== null);
  }

  function savedNode() {
    const find = (node) => (node.id === 'node-1'
      ? node
      : (node.children ?? []).reduce((hit, child) => hit ?? find(child), undefined));
    try { return find(JSON.parse(fs.readFileSync(draftFile, 'utf8'))); }
    catch { return undefined; }
  }

  /**
   * Stand in for the preview agent: the iframe never loads in jsdom, so the canvas is fed the same
   * conversation a real preview would have — a greeting, the channel it hands back, and the
   * geometry that makes insertion points appear.
   */
  async function connectFakePreview(slots, boxes = []) {
    agentPort = null;
    agentCommands.length = 0;
    const greeting = new dom.window.Event('message');
    greeting.data = { mosetta: 'mosetta:preview-hello', protocol: 1 };
    greeting.origin = dom.window.location.origin;
    // the greeting must come FROM the canvas's own frame: with several canvases possible, the
    // editor only listens to its own contentWindow — so the fake presents exactly that, with
    // postMessage intercepted to catch the answered channel
    const frameWindow = q('[data-canvas="sandbox"] iframe').contentWindow;
    frameWindow.postMessage = (_message, options) => {
      agentPort = options.transfer[0];
    };
    greeting.source = frameWindow;
    dom.window.dispatchEvent(greeting);
    await until('the canvas handed the agent a channel', () => agentPort !== null);
    // …and took it for its own: the port is handed out during the message handler, the state that
    // says the link is live lands with the render after it
    await until('the canvas is on the channel', () => q('[data-overlay-connected]') !== null);
    agentPort.onmessage = (message) => agentCommands.push(message.data);
    agentPort.postMessage({
      t: 'geometry',
      boxes,
      slots,
      viewport: { width: 800, height: 600 },
      scroll: { x: 0, y: 0 },
    });
  }

  beforeAll(async () => {
    const PORT = await freePort();
    const WORKER_ORIGIN = `http://127.0.0.1:${PORT}`;

    // isolated content: one page 'sandbox' with a single published empty revision — the UI does the rest
    contentRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-workbench-'));
    fs.mkdirSync(path.join(contentRoot, 'pages', 'sandbox', 'versions'), { recursive: true });
    fs.writeFileSync(
      path.join(contentRoot, 'pages', 'sandbox', 'page.json'),
      JSON.stringify({ live: 1, versions: { 1: 'published' } }),
    );
    fs.writeFileSync(path.join(contentRoot, 'pages', 'sandbox', 'versions', '1.json'), JSON.stringify({
      id: 'sandbox',
      reference: '_ns_editorapp_t_component_n_main_v_0_0_1',
      pattern: '/sandbox',
      fallback: '_ns_editorapp_t_component_n_fallback_v_0_0_1',
      // a card with a child in its NAMED slot: the outline must show that child under a titled
      // section, not inline with the default-slot ones
      children: [{
        id: 'card',
        reference: '_ns_mosetta-ui_t_component_n_card_v_0_0_1',
        settings: { title: 'Card', description: '' },
        children: [{
          id: 'badge',
          reference: '_ns_mosetta-ui_t_component_n_text_v_0_0_1',
          slot: 'footer',
          settings: {},
          children: [],
        }],
      }],
    }));
    // second page CONTAINING a dock — editing it must NOT recurse (dock renders a preview stub)
    fs.mkdirSync(path.join(contentRoot, 'pages', 'meta', 'versions'), { recursive: true });
    fs.writeFileSync(
      path.join(contentRoot, 'pages', 'meta', 'page.json'),
      JSON.stringify({ live: 1, versions: { 1: 'published' } }),
    );
    fs.writeFileSync(path.join(contentRoot, 'pages', 'meta', 'versions', '1.json'), JSON.stringify({
      id: 'meta',
      reference: '_ns_editorapp_t_component_n_main_v_0_0_1',
      pattern: '/meta',
      fallback: '_ns_editorapp_t_component_n_fallback_v_0_0_1',
      children: [{
        id: 'meta-dock',
        reference: '_ns_mosetta-ui_t_component_n_dock_v_0_0_1',
        settings: { storageKey: 'meta', panels: [{ id: 'a', child: 'meta-a', title: 'A', dock: 'center' }] },
        children: [],
      }],
    }));

    // ONE port: dev brings up workerd with static, render AND the content channel —
    // the editor needs exactly the channel, so the test drives the real dev, not a harness provider
    dev = await startDev({ ...nodeBinding, root, port: PORT, contentRoot, write: true, typecheck: false });

    const nodeFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = (input, init) =>
      nodeFetch(typeof input === 'string' && input.startsWith('/') ? `${WORKER_ORIGIN}${input}` : input, init);

    page = JSON.parse(fs.readFileSync(path.join(distro, 'pages', 'draft.json'), 'utf8'));
    assert.ok(JSON.stringify(page).includes('_t_component_n_dock_'), 'workbench rev 4 is the dock composition');

    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: `${WORKER_ORIGIN}/draft`,
      pretendToBeVisual: true,
    });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    if (!globalThis.MessageChannel) globalThis.MessageChannel = MessageChannel;
    class ResizeObserverShim { observe() {} unobserve() {} disconnect() {} }
    globalThis.ResizeObserver = ResizeObserverShim;
    dom.window.ResizeObserver = ResizeObserverShim;

    require('systemjs/dist/system-node.cjs');
    require('systemjs/dist/extras/named-register.js'); // artifacts are NAMED registers (SSR stage 1)
    const System = globalThis.System;
    installResolver(System, { base: pathToFileURL(distro).href.replace(/\/?$/, '/'), config: page.settings && page.settings.versions });

    const collect = (node, acc) => {
      if (node?.reference) acc.add(node.reference);
      for (const c of node.children || []) collect(c, acc);
      return acc;
    };
    const refs = collect(page, new Set());
    if (page.fallback) refs.add(page.fallback);
    loader = createModuleLoader(System, (ref) => pathToFileURL(path.join(distro, 'modules', ref, `${ref}.js`)).href);
    await Promise.all([...refs].map((ref) => loader.load(ref)));

    globalThis[HOLDER] = { getModule: (ref) => loader.get(ref), loadModule: (ref) => loader.load(ref) };
    rootEl = globalThis.document.getElementById('root');
    rootEl.setAttribute('data-modules-holder', HOLDER);
    await mountRoot({ loader, distro, rootEl, page });
  }, 120_000);

  afterAll(async () => {
    // SIGKILL: workerd occasionally survives SIGTERM and its stdio pipes then keep node alive forever
    await dev?.shutdown();
    try { fs.rmSync(contentRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('workbench mounts with the MINIMAL set: pages alone — the working set is onDemand', async () => {
    await until('the dock mounted its default layout', () => rootEl.querySelectorAll('.dv-tab').length > 0);
    await until('pagesPanel shows sandbox', () => q('[data-page="sandbox"]') !== null);
    expect([...rootEl.querySelectorAll('.dv-tab')].map((t) => t.textContent),
      'the first visit offers one tab; the rest arrive with the work').toEqual(['Pages']);
    expect(q('[data-tree]'), 'no tree panel yet').toBeNull();
    expect(q('[data-canvas="sandbox"], [data-canvas-empty]'), 'no canvas panel yet').toBeNull();
  });

  it('duplicate of the published revision: mutation → auto-opened editing session + the editing arrangement', async () => {
    // duplicate on the publish row → createPageDraft (fresh random id) → the session AUTO-OPENS
    // with the returned doc, and the panel asks the dock to ARRANGE the working set around the canvas
    await expandRoute('sandbox');
    click(q('[data-page="sandbox"] [data-rev="1"] [data-action="duplicate"]'));
    await until('session opened on the new draft', () => q('[data-edited-page="sandbox"]') !== null);
    await until('the editing arrangement arrived', () =>
      q('[data-tree]') !== null && rootEl.innerHTML.includes('Pages'));
    expect([...rootEl.querySelectorAll('.dv-tab')].map((t) => t.textContent).includes('Settings'),
      'no settings panel is arranged — the selected block\'s settings open beside it in the canvas').toBe(false);
    expect([...rootEl.querySelectorAll('.dv-tab')].map((t) => t.textContent).includes('Palette'),
      'no palette panel is arranged — a "+" in the canvas opens the blocks beside itself').toBe(false);
    // the tabs know WHAT they show (the dock's scoped DockTab, picked up optionally): the canvas
    // tab wears the page name, the tree says whose outline it mirrors
    const tabTitles = () => [...rootEl.querySelectorAll('.dv-tab')].map((t) => t.textContent);
    await until('the canvas tab wears the open page name', () => tabTitles().some((t) => t === 'Canvas · sandbox'));
    await until('the tree tab follows the active document', () => tabTitles().some((t) => t === 'Tree · sandbox'));
    // the draft's identity comes from the store: exactly one file under drafts/
    const draftsDir = path.join(contentRoot, 'pages', 'sandbox', 'drafts');
    const files = fs.readdirSync(draftsDir).filter((f) => f.endsWith('.json'));
    expect(files.length, 'one draft file appeared').toBe(1);
    draftId = files[0].slice(0, -'.json'.length);
    draftFile = path.join(draftsDir, files[0]);
    expect(rootEl.innerHTML.includes(`sandbox · ${draftId.slice(0, 8)}`), 'treeView header shows page + draft id').toBe(true);
  });

  it('edit on an already-open draft re-arranges the workbench instead of doing nothing', async () => {
    // the load is answered from cache and the session already holds this page, so without the
    // arrangement request the button would look dead — exactly what happens with the canvas closed.
    // The request rides the DI layout manager now (no window event to observe) — the observable
    // truth is the EFFECT: the canvas group ends up active again.
    const canvasGroupActive = () => [...rootEl.querySelectorAll('.dv-tab')]
      .find((t) => t.textContent === 'Canvas · sandbox')
      ?.closest('.dv-groupview')?.classList.contains('dv-active-group') === true;
    // the arrangement put TREE over the pages tab (top-left row): only the active tab renders,
    // so the pages panel must be brought forward again — the same click a user would make
    dom.window.dispatchEvent(new dom.window.CustomEvent('mosetta-ui:dock-focus', { detail: { slot: 'pages' } }));
    // the draft row arrives with the pages panel's refetch — under full-suite load it can lag
    // behind the session that the previous test already observed
    await expandRoute('sandbox');
    await until('the draft row is listed', () => q(`[data-page="sandbox"] [data-draft-id="${draftId}"] [data-action="open"]`) !== null);
    expect(canvasGroupActive(), 'the user wandered off — the canvas group lost focus').toBe(false);
    click(q(`[data-page="sandbox"] [data-draft-id="${draftId}"] [data-action="open"]`));
    await until('the canvas group is active again', () => canvasGroupActive());
    expect(q('[data-edited-page="sandbox"]'), 'and the open draft stays open').toBeTruthy();
  });

  it('tree: every slot gets its own titled section — the default one included', () => {
    const section = q('[data-slot="footer"]');
    expect(section, 'the outline titles the named slot').toBeTruthy();
    expect(section.textContent).toBe('#footer');
    expect(q('[data-test-id="tree-slot-row"][data-slot="default"][data-slot-of="sandbox"]'),
      'and the default slot is titled the same way').toBeTruthy();
    const pad = (sel) => Number(/(\d+)px/.exec(q(sel).getAttribute('style'))?.[1] ?? 0);
    expect(pad('[data-node-id="badge"]'), 'the slot child sits under its section, not next to the card')
      .toBeGreaterThan(pad('[data-node-id="card"]'));
  });

  it('canvas: isolated preview iframe pointed at /sandbox?previewToken=sandbox.<draftId>', async () => {
    // the canvas is an ISOLATED PREVIEW IFRAME on the page's REAL path + previewToken, naming the
    // agent to attach — derived from the canvas's OWN reference, so the preview gets the agent of
    // this very editor build.
    // matched in parts: jsdom's selector engine does not handle "&" inside an exact attribute match
    await until('canvas shows the preview iframe', () =>
      q(`[data-canvas="sandbox"] iframe[data-preview-src^="/sandbox?previewToken=sandbox.${draftId}"]`
        + '[data-preview-src$="editorBridge=_ns_mosetta-editor_t_component_n_previewBridge_v_0_0_1"]') !== null);
    // and the pointer-transparent overlay it draws selection on, still empty (no agent report yet)
    expect(q('[data-canvas="sandbox"] .canvas-view__overlay'), 'selection overlay layer present').toBeTruthy();
  });

  // the block picker lives in a popover beside the "+" that was pressed
  const picker = () => q('[data-test-id="canvas-insert-popover"]');
  const inPicker = (sel) => picker()?.querySelector(sel) ?? null;
  const search = () => inPicker('[data-test-id="block-picker-search"]');
  // types into the search the way react hears it: the native value setter, then an input event
  function typeSearch(value) {
    const input = search();
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  }
  const rowNames = () => [...picker().querySelectorAll('.block-picker__item .block-picker__name')].map((el) => el.textContent);
  // select the card, have the preview report its empty slot, press its "+"
  async function openPicker() {
    click(q('[data-node-id="card"]'));
    await connectFakePreview([
      { ownerId: 'card', slot: 'default', max: 'many', min: 0, filled: 0, x: 40, y: 60, area: { x: 20, y: 40, width: 200, height: 80 } },
    ]);
    await until('the card\'s place is offered', () => q('[data-add-point="card:default:0"]') !== null);
    click(q('[data-add-point="card:default:0"]'));
    await until('the block picker opened beside the "+"', () => picker() !== null);
    await until('with the catalog in it', () => inPicker(`[data-component="${HEADING}"]`) !== null);
  }
  async function closePicker() {
    click(q('[data-test-id="canvas-insert-close"]'));
    await until('the picker closed', () => picker() === null);
  }

  it('insert: a "+" opens the blocks beside it, and a pick puts the block there', async () => {
    // offers follow the SELECTION: with the page root selected the preview offers the page's own
    // ends, and the card's place appears only once the card is the selected block
    await connectFakePreview([
      { ownerId: 'card', slot: 'default', max: 'many', min: 0, filled: 0, x: 40, y: 60, area: { x: 20, y: 40, width: 200, height: 80 } },
    ]);
    expect(q('[data-add-point="card:default:0"]'), 'not offered while the root is selected').toBeNull();
    expect(picker(), 'no place, no picker').toBeNull();
    await openPicker();
    // the popover names the place in the preview's own words — never a raw node id
    expect(picker().querySelector('.canvas-view__settings-name').textContent).toContain('add into card#default');
    expect(dom.window.document.activeElement, 'the search takes the focus — the picker opens to be typed into')
      .toBe(search());
    // the picked container is marked in the preview; the rest of the overlay and the block's
    // settings step back — naming a place is its own mode
    expect(q('[data-slot-target]'), 'the picked container is marked in the preview').toBeTruthy();
    expect(q('[data-test-id="inspector-select-box"]'), 'the rest of the overlay steps back').toBeNull();
    expect(q('[data-test-id="canvas-settings"]'), 'the settings popover yields to the picker').toBeNull();

    // a pick → module loaded through the holder, settings SEEDED from defaultSettings()
    click(inPicker(`[data-component="${HEADING}"]`));
    await until('node inserted + selected', () => q('[data-node-id="node-1"][data-selected]') !== null);
    await until('and it landed INSIDE the card, not at the root', () =>
      savedNode() !== undefined && JSON.parse(fs.readFileSync(draftFile, 'utf8'))
        .children.find((n) => n.id === 'card')?.children.some((c) => c.id === 'node-1'));
    expect(picker(), 'the picked place is spent — the picker closes').toBeNull();
    // a block of a kind this realm never loaded cannot be re-rendered into the running preview:
    // that one case rebuilds the frame — and only once the draft on disk carries the block, since
    // the shell behind ?previewToken renders the SAVED revision
    await until('the frame was rebuilt for the new kind of block', () =>
      q('[data-canvas="sandbox"] iframe').getAttribute('data-frame-build') === '1');
    // and the rebuild is not over until the link is: the new frame is a new realm, so the editor
    // drops the channel it had and waits to be greeted again
    await until('the rebuilt frame is waiting for its agent', () => q('[data-overlay-connected]') === null);
  });

  it('block picker: a provider branch folds away, and remembers being folded', async () => {
    await openPicker();
    const branch = '[data-branch="mosetta-ui@0.0.1"]';
    expect(inPicker(`${branch} [data-component="${HEADING}"]`), 'the branch starts open').toBeTruthy();
    click(inPicker(`${branch} [data-action="toggle-branch"]`));
    await until('the branch folded', () => inPicker(`${branch} [data-component="${HEADING}"]`) === null);
    expect(inPicker(`${branch}[data-collapsed]`), 'and says so').toBeTruthy();
    // an arrangement of the workbench, like the dock's own layout — never content
    expect(dom.window.localStorage.getItem('mosetta-editor:palette-collapsed'))
      .toContain('mosetta-ui@0.0.1');
    click(inPicker(`${branch} [data-action="toggle-branch"]`));
    await until('and opens again', () => inPicker(`${branch} [data-component="${HEADING}"]`) !== null);
    await closePicker();
  });

  it('block picker: the search forgives typos and the other keyboard layout, in one flat list', async () => {
    await openPicker();
    typeSearch('руфв'); // "head" typed with the Russian layout on
    await until('the other layout found the heading', () => rowNames()[0] === 'heading');
    expect(inPicker('[data-action="toggle-branch"]'), 'a search shows one flat list, no branches').toBeNull();
    expect(inPicker('.block-picker__name mark')?.textContent, 'the matched letters are lit').toBe('head');
    typeSearch('hedaing'); // a swapped pair
    await until('a typo still finds it', () => rowNames()[0] === 'heading');
    typeSearch('zzzzzz');
    await until('nothing matches — and it says so', () => picker().textContent.includes('Nothing matches'));
    // Escape clears the search first, and closes the picker only after that
    const escape = () => search().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    escape();
    await until('the search is cleared, the branches are back', () => inPicker('[data-action="toggle-branch"]') !== null);
    escape();
    await until('and the second Escape closes the picker', () => picker() === null);
  });

  it('block picker: holding a component shows it, rendered from its own defaults', async () => {
    await openPicker();
    // the bubble lives in a PORTAL on the document body — the popover it belongs to clips its own
    // content, and this has to leave it entirely
    const bubble = () => dom.window.document.querySelector('[data-component-preview]');
    const row = inPicker(`[data-component="${HEADING}"]`);
    row.dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true }));
    await until('the preview appears once the row is held', () => bubble() !== null);
    await until('with the block itself inside it', () => bubble().textContent.includes('Heading'));
    expect(bubble().getAttribute('data-component-preview')).toBe(HEADING);
    // …and it is inside a scope host of the module that shows it: a module's css is scoped to its
    // class, and markup portalled onto the body would otherwise arrive with no styles at all
    expect(bubble().closest('._ns_mosetta-editor_t_component_n_canvas_v_0_0_1'),
      'the portal carries the module scope its css is written against').toBeTruthy();

    // the SAME application serves the next row — the tree is handed over, not mounted again
    const textRow = inPicker(`[data-component="${TEXT}"]`);
    textRow.dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true }));
    await until('the next block takes its place in the bubble', () =>
      bubble()?.getAttribute('data-component-preview') === TEXT && bubble().textContent.includes('Lorem ipsum'));
    textRow.dispatchEvent(new dom.window.MouseEvent('mouseout', { bubbles: true, relatedTarget: rootEl }));

    row.dispatchEvent(new dom.window.MouseEvent('mouseout', { bubbles: true, relatedTarget: rootEl }));
    await until('and it goes with the pointer', () => bubble() === null);

    // a preview is DECLARED: a module whose editor facet names none — or that has no editor facet
    // at all — shows nothing, rather than a guess at how it looks alone
    const plainRow = inPicker('[data-component="_ns_mosetta-editor_t_component_n_canvas_v_0_0_1"]');
    expect(plainRow.getAttribute('data-has-editor'), 'the canvas ships no editor facet').toBe('false');
    plainRow.dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 400)); // twice the hold, and then some
    expect(bubble(), 'nothing declared, nothing shown').toBeNull();
    plainRow.dispatchEvent(new dom.window.MouseEvent('mouseout', { bubbles: true, relatedTarget: rootEl }));
    await closePicker();
  });

  it('block picker: a page root is not a block, and is not offered as one', async () => {
    await openPicker();
    // the build marks the facet that imported defineRootComponentModule; a root takes the page's
    // tree as a prop and can never be someone's child, so the list leaves it out
    expect(inPicker('[data-component="_ns_editorapp_t_component_n_main_v_0_0_1"]'),
      'the demo app\'s root module is not offered').toBeNull();
    expect(inPicker('[data-component="_ns_editorapp_t_component_n_fallback_v_0_0_1"]'),
      'a fallback IS ui like any other, and stays').toBeTruthy();
    await closePicker();
  });

  it('block picker: a preview that cannot be rendered says so', async () => {
    await openPicker();
    const holder = globalThis[HOLDER];
    const load = holder.loadModule;
    holder.loadModule = (reference) => (reference === TEXT
      ? Promise.reject(new Error('the module refuses to load'))
      : load(reference));
    const bubble = () => dom.window.document.querySelector('[data-component-preview]');
    const row = inPicker(`[data-component="${TEXT}"]`);
    row.dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true }));
    await until('the bubble says what happened instead of showing nothing', () =>
      bubble()?.querySelector('[data-preview-failed]') !== null && bubble()?.querySelector('[data-preview-failed]') !== undefined);
    // …and says it in the BUBBLE's pixels: the stage is a page scaled down by four, where a
    // sentence comes out three pixels tall — which is how "it shows nothing" happened before
    expect(bubble().querySelector('.palette-preview__stage [data-preview-failed]'),
      'a message never goes through the scaler').toBeNull();
    row.dispatchEvent(new dom.window.MouseEvent('mouseout', { bubbles: true, relatedTarget: rootEl }));
    await until('gone with the pointer, like any other preview', () => bubble() === null);
    holder.loadModule = load;
    await closePicker();
    click(q('[data-node-id="node-1"]')); // back to the node the following tests expect
  });

  it('a slot that already holds children offers both of its ends in one control', async () => {
    click(q('[data-node-id="card"]'));
    await connectFakePreview([
      { ownerId: 'card', slot: 'default', max: 'many', min: 0, filled: 2, x: 40, y: 60, area: { x: 20, y: 40, width: 200, height: 80 } },
    ]);
    await until('both ends of the filled slot are offered', () =>
      q('[data-add-point="card:default:0"]') !== null && q('[data-add-point="card:default:2"]') !== null);
    // one control, two places: reaching the start otherwise means selecting the first child first
    expect(q('[data-add-offer="slot:card:default"]').querySelectorAll('[data-add-point]'))
      .toHaveLength(2);
    // each end says which one it is and of what — the same words the control unfolds on hover
    // (react synthesises pointer-enter from events jsdom does not produce, so the wording is
    // pinned where it also lives: the accessible name)
    expect(q('[data-add-point="card:default:0"]').getAttribute('aria-label'))
      .toBe('add to start of card#default');
    expect(q('[data-add-point="card:default:2"]').getAttribute('aria-label'))
      .toBe('add to end of card#default');
    click(q('[data-node-id="node-1"]')); // back to the node the following tests expect
  });

  it('action bar: restart builds a fresh frame, full screen covers everything', async () => {
    expect(q('[data-action="restart"]'), 'the bar is there — and with it the room a top label needs').toBeTruthy();
    expect(q('[data-canvas="sandbox"] iframe[data-frame-build]'), 'the frame says which build it is').toBeTruthy();

    // something IS drawn while the preview is a panel: the selected block's outline
    await connectFakePreview([], [
      { id: 'node-1', reference: HEADING, depth: 1, x: 10, y: 10, width: 200, height: 120 },
    ]);
    await until('the selection is outlined', () => q('[data-test-id="inspector-select-box"]') !== null);

    click(q('[data-action="fullscreen"]'));
    await until('the stage covers everything', () => q('[data-canvas="sandbox"][data-fullscreen]') !== null);
    expect(q('[data-action="exit-fullscreen"]'), 'and can be left again').toBeTruthy();
    // full screen is the page and nothing else — the editor draws nothing over it, and the agent
    // is told to stop swallowing clicks: a frame covering the screen whose links refuse to open
    // would be the worst of both
    expect(q('[data-test-id="inspector-select-box"]'), 'nothing of the editor is drawn over it').toBeNull();
    await until('the page is handed back for the duration', () =>
      agentCommands.filter((command) => command.t === 'armed').at(-1)?.armed === false);

    click(q('[data-action="exit-fullscreen"]'));
    await until('back to the panel', () => q('[data-canvas="sandbox"][data-fullscreen]') === null);
    await until('and the editor takes the preview back', () =>
      agentCommands.filter((command) => command.t === 'armed').at(-1)?.armed === true);
    expect(q('[data-test-id="inspector-select-box"]'), 'with what it was drawing').toBeTruthy();
  });

  it('inspector off: the preview is handed back to the page, and nothing offers a place', async () => {
    await connectFakePreview([]);
    click(q('[data-action="inspect"]'));
    await until('the agent was told to stop taking clicks', () =>
      agentCommands.some((command) => command.t === 'armed' && command.armed === false));
    expect(q('[data-add-point]'), 'and nothing offers a place to add into').toBeNull();
    expect(q('[data-action="inspect"][data-inspecting]'), 'and the button shows the state').toBeNull();

    click(q('[data-action="inspect"]'));
    await until('and back again', () =>
      agentCommands.some((command) => command.t === 'armed' && command.armed === true));
  });

  it('a click cancels the picked place first, and the selection only after it', async () => {
    click(q('[data-node-id="card"]'));
    await connectFakePreview([
      { ownerId: 'card', slot: 'default', max: 'many', min: 0, filled: 0, x: 40, y: 60, area: { x: 20, y: 40, width: 200, height: 80 } },
    ]);
    await until('the card offers its place', () => q('[data-add-point="card:default:0"]') !== null);
    // the pointer is ON the control when it is pressed — and the control then leaves the screen
    // without a pointer-leave, which is how a hover used to survive its own control
    q('[data-add-point="card:default:0"]')
      .dispatchEvent(new dom.window.MouseEvent('pointerover', { bubbles: true }));
    click(q('[data-add-point="card:default:0"]'));
    await until('the place is waiting', () => q('[data-slot-target]') !== null);

    agentPort.postMessage({ t: 'pick', nodeId: null });
    await until('the first click takes the place back', () => q('[data-slot-target]') === null);
    expect(q('[data-node-id="card"][data-selected]'), 'and leaves the block selected').toBeTruthy();

    agentPort.postMessage({ t: 'pick', nodeId: null });
    await until('the second click lets the block go', () => q('[data-node-id="card"][data-selected]') === null);
    click(q('[data-node-id="card"]'));
    expect(q('[data-slot-target]'), 'and nothing green comes back with the selection').toBeNull();
    click(q('[data-node-id="node-1"]')); // back to the node the following tests expect
  });

  it('a click on nothing in the preview clears the selection', async () => {
    click(q('[data-node-id="card"]'));
    await until('the card is selected', () => q('[data-node-id="card"][data-selected]') !== null);
    await connectFakePreview([]);
    agentPort.postMessage({ t: 'pick', nodeId: null });
    await until('and a click on the page background lets it go', () =>
      q('[data-node-id="card"][data-selected]') === null);
    click(q('[data-node-id="node-1"]')); // back to the node the following tests expect
  });

  it('Ctrl turns the pick yellow: branches select whole, and the modes exclude each other', async () => {
    // multi-selection (the substrate of copy/paste): same hover, same click, same tree — in
    // yellow. The modes are exclusive in the SESSION, so canvas and tree agree by construction.
    await connectFakePreview([], [
      { id: 'card', reference: '_ns_mosetta-ui_t_component_n_card_v_0_0_1', depth: 0, x: 10, y: 10, width: 300, height: 200 },
      { id: 'node-1', reference: '_ns_mosetta-ui_t_component_n_heading_v_0_0_1', depth: 1, x: 20, y: 40, width: 100, height: 40 },
    ]);
    // the owner's example starts from an ordinary blue selection — the page background first
    // steps out of whatever the previous step left selected…
    agentPort.postMessage({ t: 'pick', nodeId: null });
    agentPort.postMessage({ t: 'pick', nodeId: 'card' });
    await until('the ordinary selection is blue', () => q('[data-test-id="inspector-select-box"][data-outline-node="card"]') !== null);
    // …a click away from the selected block closes its card instead of opening another block's:
    // the next click picks
    agentPort.postMessage({ t: 'pick', nodeId: 'node-1' });
    await until('a click away steps out of the selection', () => q('[data-test-id="inspector-select-box"]') === null);
    agentPort.postMessage({ t: 'pick', nodeId: 'card' });
    await until('the next click picks', () => q('[data-test-id="inspector-select-box"][data-outline-node="card"]') !== null);
    agentPort.postMessage({ t: 'pick', nodeId: 'card' });
    await new Promise((r) => setTimeout(r, 50));
    expect(q('[data-test-id="inspector-select-box"][data-outline-node="card"]'), 'a click on the selected block keeps it').not.toBeNull();

    // …a ctrl-hover is the usual hover in the mode's colour…
    agentPort.postMessage({ t: 'hover', nodeId: 'node-1', ctrl: true });
    await until('a ctrl-hover wears yellow', () => q('[data-test-id="inspector-hover-pick-box"]') !== null);

    // …and a ctrl-click dissolves the blue mode and picks the branch WHOLE
    agentPort.postMessage({ t: 'pick', nodeId: 'card', ctrl: true });
    await until('the branch wears the yellow frame', () => q('[data-test-id="inspector-pick-box"][data-outline-node="card"]') !== null);
    expect(q('[data-test-id="inspector-select-box"]'), 'the blue mode dissolved').toBeNull();
    expect(q('[data-node-id="card"][data-multi-selected]'), 'the tree row lights up to match').toBeTruthy();
    expect(q('[data-node-id="node-1"][data-multi-selected]'), 'children light up through their root').toBeTruthy();
    expect(q('[data-node-id="badge"][data-multi-selected]')).toBeTruthy();
    // …and the inspector tells the same story box for box: everything picked is yellow — the
    // covered child wears its own thin pick box, not only a lit tree row
    expect(q('[data-test-id="inspector-pick-box"][data-outline-node="node-1"]'),
      'the covered child is framed in the canvas too, not only in the tree').toBeTruthy();

    // the editor realm's own key state colours the tree's hover — the container wears the mode
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Control', ctrlKey: true }));
    await until('the tree knows the modifier is down', () => q('[data-tree]').className.includes('tree-view--ctrl'));
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keyup', { key: 'Control', ctrlKey: false }));
    await until('and lets it go with the key', () => !q('[data-tree]').className.includes('tree-view--ctrl'));

    // a ctrl-click on a PICKED child unpicks the element with its subtree — and NOTHING else:
    // pickedness is per element, so the parent keeps its own pick ("the card without this text"
    // is exactly what a copy wants to express — the bug this pins took the card down too)
    agentPort.postMessage({ t: 'pick', nodeId: 'node-1', ctrl: true });
    await until('the clicked element left the selection', () => q('[data-node-id="node-1"][data-multi-selected]') === null);
    expect(q('[data-node-id="card"][data-multi-selected]'), 'the parent keeps its own pick').toBeTruthy();
    expect(q('[data-node-id="badge"][data-multi-selected]'), 'and so does the sibling').toBeTruthy();
    expect(q('[data-test-id="inspector-pick-box"][data-outline-node="card"]'),
      'the canvas still frames the card').toBeTruthy();

    // pick the element back, so the release below sweeps the whole family
    agentPort.postMessage({ t: 'pick', nodeId: 'node-1', ctrl: true });
    await until('the whole branch again', () => q('[data-node-id="node-1"][data-multi-selected]') !== null);

    // a second ctrl-click releases the branch whole
    agentPort.postMessage({ t: 'pick', nodeId: 'card', ctrl: true });
    await until('released with its children', () => q('[data-multi-selected]') === null);

    // a SLOT ROW is a door to its children: ctrl+click on the card's #default picks node-1 (its
    // only default child) — the parent itself is untouched, and the row lights when all are in
    const slotRow = () => q('[data-test-id="tree-slot-row"][data-slot="default"][data-slot-of="card"]');
    expect(slotRow(), 'the default slot is titled like any named one').toBeTruthy();
    slotRow().dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, ctrlKey: true }));
    await until('the slot\'s children are picked through the door', () => q('[data-node-id="node-1"][data-multi-selected]') !== null);
    expect(slotRow().getAttribute('data-multi-selected'), 'the slot row lights — all its children are in').toBe('true');
    expect(q('[data-node-id="card"][data-multi-selected]'), 'the parent itself is untouched').toBeNull();
    slotRow().dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, ctrlKey: true }));
    await until('and the same door releases them', () => q('[data-node-id="node-1"][data-multi-selected]') === null);

    // the tree speaks through the same door: ctrl-click a row, the canvas mirrors it
    q('[data-node-id="node-1"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, ctrlKey: true }));
    await until('a tree ctrl-click picks the branch', () => q('[data-node-id="node-1"][data-multi-selected]') !== null);
    await until('and the canvas wears the same yellow', () => q('[data-test-id="inspector-pick-box"][data-outline-node="node-1"]') !== null);

    // back to the ordinary world for the tests after this one
    click(q('[data-node-id="node-1"]'));
    await until('a plain click restores the blue mode', () => q('[data-node-id="node-1"][data-selected]') !== null);
    expect(q('[data-multi-selected]'), 'and the yellow mode dissolved back').toBeNull();
  });

  it('copy puts a JSON envelope on the clipboard, paste brings the structure back as one step', async () => {
    // the toolbar goes through navigator.clipboard (stubbed — jsdom has none); the keyboard goes
    // through the NATIVE paste event. What travels is text/plain JSON with a marker — which is
    // exactly why this works between tabs: the OS clipboard is the transport.
    let clipText = '';
    const clipboardStub = {
      writeText: (text) => { clipText = text; return Promise.resolve(); },
      readText: () => Promise.resolve(clipText),
    };
    // BOTH navigators: module code resolves the bare global (node's own navigator in this
    // harness), while anything window-scoped sees jsdom's
    for (const nav of [dom.window.navigator, globalThis.navigator]) {
      Object.defineProperty(nav, 'clipboard', { configurable: true, value: clipboardStub });
    }

    // nothing copyable with the page root selected → the copy button is gray
    click(q('[data-node-id="sandbox"]'));
    await until('the copy button is gray on the root', () => q('[data-test-id="canvas-copy-button"]').disabled === true);

    // pick the card whole (yellow) → copy lights up; the click captures the envelope
    agentPort.postMessage({ t: 'pick', nodeId: 'card', ctrl: true });
    await until('the copy button lights up with the pick', () => q('[data-test-id="canvas-copy-button"]').disabled === false);
    expect(q('[data-test-id="canvas-paste-button"]').disabled, 'paste is offered — a draft is open').toBe(false);
    click(q('[data-test-id="canvas-copy-button"]'));
    await until('the clipboard holds the envelope', () => clipText.includes('mosetta:blocks'));
    const notice = (kind) => dom.window.document.querySelector(`[data-test-id="notice"][data-notice-kind="${kind}"]`);
    expect(notice('copy')?.textContent, 'the copy got its receipt in the corner').toContain('Copied 1 block');
    const envelope = JSON.parse(clipText);
    expect(envelope.blocks, 'one top-level block').toHaveLength(1);
    expect(envelope.blocks[0].children.map((c) => c.id).sort(), 'the structure came along').toEqual(['badge', 'node-1']);

    // paste at the root through the KEYBOARD door: the native event carries the text itself
    click(q('[data-node-id="sandbox"]'));
    const pasteEvent = new dom.window.Event('paste', { bubbles: true });
    pasteEvent.clipboardData = { getData: () => clipText };
    dom.window.document.body.dispatchEvent(pasteEvent);
    await until('a copy of the card landed, renumbered', () => q('[data-node-id="node-2"]') !== null);
    expect(q('[data-node-id="node-3"]'), 'its children arrived with it').toBeTruthy();
    expect(q('[data-node-id="node-4"]')).toBeTruthy();
    await until('the paste selected its first block', () => q('[data-node-id="node-2"][data-selected]') !== null);
    expect(notice('paste')?.textContent, 'and so did the paste').toContain('Pasted 1 block');

    // the WHOLE paste is one step: a single Ctrl+Z sweeps it
    dom.window.document.body.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
    await until('one undo takes the whole paste back', () => q('[data-node-id="node-2"]') === null);
    expect(notice('undo'), 'an effective undo announces itself').toBeTruthy();

    // CUT: the copy carries the hole, the PAGE loses the region whole — the unpicked child
    // has nowhere to stay and goes with its parent
    agentPort.postMessage({ t: 'pick', nodeId: 'card', ctrl: true });
    await until('picked again for the cut', () => q('[data-node-id="card"][data-multi-selected]') !== null);
    expect(q('[data-test-id="canvas-cut-button"]').disabled, 'the cut button lights with the pick').toBe(false);
    agentPort.postMessage({ t: 'pick', nodeId: 'node-1', ctrl: true }); // the hole
    await until('the hole is in place before the scissors close', () => q('[data-node-id="node-1"][data-multi-selected]') === null);
    let cutText = '';
    const cutEvent = new dom.window.Event('cut', { bubbles: true });
    cutEvent.clipboardData = { setData: (_type, value) => { cutText = value; }, getData: () => '' };
    dom.window.document.body.dispatchEvent(cutEvent);
    await until('the card left the page whole', () => q('[data-node-id="card"]') === null);
    expect(notice('cut')?.textContent, 'the scissors got their receipt').toContain('Cut 1 block');
    expect(q('[data-node-id="node-1"]'), 'the unpicked child had nowhere to stay').toBeNull();
    expect(JSON.parse(cutText).blocks[0].children.map((c) => c.id),
      'while the clipboard copy carries only what was picked').toEqual(['badge']);

    // …and one undo brings the whole cut back
    dom.window.document.body.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
    await until('one undo restores the page', () => q('[data-node-id="node-1"]') !== null);
    click(q('[data-node-id="node-1"]')); // the state the tests after this one expect
    await until('back to the ordinary selection', () => q('[data-node-id="node-1"][data-selected]') !== null);
  });

  it('a slot row can BE the selection: copy takes its children, cut empties it, paste refills it', async () => {
    // an EMPTY declared slot shows too: the preview knows it, the document cannot
    await connectFakePreview([
      { ownerId: 'card', slot: 'extra', max: 'many', min: 0, filled: 0, x: 10, y: 10, area: { x: 10, y: 10, width: 100, height: 40 } },
    ]);
    await until('the empty declared slot got its row', () =>
      q('[data-test-id="tree-slot-row"][data-slot="extra"][data-slot-of="card"]') !== null);

    const row = () => q('[data-test-id="tree-slot-row"][data-slot="footer"][data-slot-of="card"]');
    click(row());
    await until('the slot row wears the selection', () => row()?.getAttribute('data-selected') === 'true');
    expect(q('[data-node-id][data-selected]'), 'no node is blue — the slot is').toBeNull();

    // copy: the envelope is the slot's children
    let text = '';
    const copyEvent = new dom.window.Event('copy', { bubbles: true });
    copyEvent.clipboardData = { setData: (_type, value) => { text = value; } };
    dom.window.document.body.dispatchEvent(copyEvent);
    await until('the envelope holds the slot\'s child', () => text.includes('"badge"'));

    // cut: the slot empties but STAYS selected — its row survives for the paste back
    const cutEvent = new dom.window.Event('cut', { bubbles: true });
    cutEvent.clipboardData = { setData: () => undefined };
    dom.window.document.body.dispatchEvent(cutEvent);
    await until('the slot emptied', () => q('[data-node-id="badge"]') === null);
    expect(row(), 'the selected slot row survives its own cut').toBeTruthy();
    expect(row().getAttribute('data-selected')).toBe('true');

    // paste: back INSIDE the very slot, renumbered
    const pasteEvent = new dom.window.Event('paste', { bubbles: true });
    pasteEvent.clipboardData = { getData: () => text };
    dom.window.document.body.dispatchEvent(pasteEvent);
    await until('the copy landed back inside the slot', () => q('[data-node-id="node-2"]') !== null);

    // two undos put the fixture ids back for the tests after this one
    const chord = () => dom.window.document.body.dispatchEvent(
      new dom.window.KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }),
    );
    chord();
    await until('the paste is undone', () => q('[data-node-id="node-2"]') === null);
    chord();
    await until('and the cut is undone — badge is back', () => q('[data-node-id="badge"]') !== null);
    click(q('[data-node-id="node-1"]'));
    await until('blue back where the next tests expect it', () => q('[data-node-id="node-1"][data-selected]') !== null);
  });

  it('the move mode: the row\'s move button arms it, a purple tip in a gap lands it', async () => {
    // the mode is its own — isolated from every selection; rows stop being targets, the GAPS
    // between them take over, and clicking the tip commits one 'move' step
    const stableRow = q('[data-node-id="sandbox"]');
    click(q('[data-node-id="badge"] [data-test-id="tree-move-button"]'));
    await until('the tree entered the move mode', () => q('[data-tree][data-tree-moving="badge"]') !== null);
    // rows must update IN PLACE: a remounted row forest collapses the panel's content for a
    // moment and the browser clamps its scroll to the top (the bug this pins)
    expect(q('[data-node-id="sandbox"]'), 'the row is the same DOM node across the mode switch').toBe(stableRow);
    expect(q('[data-node-id="badge"][data-moving]'), 'the traveller wears the mode\'s colour').toBeTruthy();
    expect(q('[data-node-id][data-selected]'), 'no selection survives the mode — isolation').toBeNull();
    // the two positions around the traveller itself offer nothing (they are the same place)
    expect(q('[data-test-id="tree-move-zone"][data-move-parent="card"][data-move-slot="footer"]'),
      'no zone in the slot where only the traveller lives').toBeNull();

    // the gap AFTER node-1 in the card's default slot: click its purple tip
    const zone = q('[data-test-id="tree-move-zone"][data-move-parent="card"][data-move-slot="default"][data-move-index="1"]');
    expect(zone, 'a legal landing place offers its gap').toBeTruthy();
    click(zone.querySelector('[data-test-id="tree-move-tip"]'));
    await until('the move landed and the mode ended', () => q('[data-tree][data-tree-moving]') === null);
    expect(q('[data-test-id="tree-slot-row"][data-slot="footer"][data-slot-of="card"]'),
      'the footer emptied and its row went with it').toBeNull();
    await until('the traveller came out selected', () => q('[data-node-id="badge"][data-selected]') !== null);
    expect(dom.window.document.querySelector('[data-test-id="notice"][data-notice-kind="move"]'),
      'the journey got its receipt').toBeTruthy();

    // Escape leaves the mode without moving anything
    click(q('[data-node-id="node-1"] [data-test-id="tree-move-button"]'));
    await until('armed again', () => q('[data-tree][data-tree-moving="node-1"]') !== null);
    dom.window.document.body.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await until('Escape is the way out', () => q('[data-tree][data-tree-moving]') === null);

    // one undo takes the journey back, and the fixture is whole for the tests after this one
    dom.window.document.body.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
    await until('one undo brings badge home to the footer', () =>
      q('[data-test-id="tree-slot-row"][data-slot="footer"][data-slot-of="card"]') !== null);
    click(q('[data-node-id="node-1"]'));
    await until('blue back where the next tests expect it', () => q('[data-node-id="node-1"][data-selected]') !== null);
  });

  it('the selection carries its own delete — the root does not', async () => {
    const box = (id) => ({ id, reference: '_ns_mosetta-ui_t_component_n_text_v_0_0_1', depth: 1, x: 20, y: 40, width: 200, height: 120 });
    // the geometry of both, so either can be the selected one without another conversation (a save
    // re-keys the frame, and the boxes of the realm that is gone go with it)
    await connectFakePreview([], [box('sandbox'), box('badge')]);

    // the root IS the page: there is no page left without it, so it is offered no way out
    click(q('[data-node-id="sandbox"]'));
    await until('the selection is outlined with its size', () => q('[data-outline-corner="sandbox"]') !== null);
    expect(q('[data-outline-corner="sandbox"] [data-test-id="inspector-remove-button"]'),
      'the page itself cannot be deleted from its own preview').toBeNull();

    click(q('[data-node-id="badge"]'));
    // one unbroken chip: what the block measures, and the action on the block it measures
    await until('a block does carry one, in the same corner as its size', () =>
      q('[data-outline-corner="badge"] [data-test-id="inspector-size-tip"]') !== null
      && q('[data-outline-corner="badge"] [data-test-id="inspector-remove-button"]') !== null);

    click(q('[data-outline-corner="badge"] [data-test-id="inspector-remove-button"]'));
    await until('the block left the draft', () => q('[data-node-id="badge"]') === null);
    // only the TREE must have let the block go — the draft's history legitimately remembers it
    // (the removal itself is recorded with a before-snapshot that still holds "badge")
    await until('and the removal reached disk on the next lull', () => {
      const { history: _history, ...tree } = JSON.parse(fs.readFileSync(draftFile, 'utf8'));
      return !JSON.stringify(tree).includes('"badge"');
    });
    click(q('[data-node-id="node-1"]')); // back to the node the following tests expect
  });

  it('the page\'s own ends hang off the page, not off whatever block sits at the top', async () => {
    click(q('[data-node-id="sandbox"]'));
    // a narrow first block: hung off ITS right edge, the control lands in the far top corner with
    // its label unfolding off the screen — the place belongs to the page, so it takes the page's side
    await connectFakePreview([], [
      { id: 'card', reference: '_ns_mosetta-ui_t_component_n_card_v_0_0_1', depth: 0, x: 20, y: 0, width: 120, height: 60 },
    ]);
    await until('the page offers its ends', () => q('[data-add-offer="page:start"]') !== null);
    const anchorOf = (key) => Number(/translate\((-?[\d.]+)px/.exec(q(`[data-add-offer="${key}"]`).getAttribute('style'))[1]);
    expect(anchorOf('page:start'), 'the viewport\'s right side (800), not the block\'s (140)').toBe(800);
    expect(anchorOf('page:end'), 'both ends of the page share that side').toBe(800);

    // and the band the place lights up spans the page's own width — a row of the page, not the
    // column of whichever block it stands next to
    click(q('[data-add-point="sandbox:default:0"]'));
    await until('the place is marked', () => q('[data-slot-target]') !== null);
    expect(q('[data-slot-target]').getAttribute('style'), 'the page is 800 wide, the block 120')
      .toContain('width: 800px');
    agentPort.postMessage({ t: 'pick', nodeId: null });
    await until('the place is taken back', () => q('[data-slot-target]') === null);
    click(q('[data-node-id="node-1"]')); // back to the node the following tests expect
  });

  it('settings form + autosave: typing reaches the preview live, the frame is not rebuilt', async () => {
    await connectFakePreview([]);
    const buildOf = () => q('[data-canvas="sandbox"] iframe').getAttribute('data-frame-build');
    const build = buildOf();
    // the canvas popover hosts the heading's .editor.tsx form (loaded through the protocol)
    await until('settings form mounted', () => q('[data-settings-form="node-1"] textarea[data-field="text"]') !== null);
    expect(q('[data-test-id="canvas-settings"] [data-settings-form="node-1"]'), 'the form lives in the canvas, beside the block').not.toBeNull();
    const textInput = q('[data-settings-form="node-1"] textarea[data-field="text"]');
    expect(textInput.value, 'form draft starts from the seeded settings').toBe('Heading');

    const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set;
    setValue.call(textInput, 'Hello Distro');
    textInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    expect(q('[data-dirty]'), 'session marked dirty').toBeTruthy();

    // LIVE: the edited tree goes over the channel as it is typed — no wait for a save, no reload
    await until('the typed tree reached the preview', () => agentCommands.some(
      (command) => command.t === 'page' && JSON.stringify(command.page).includes('Hello Distro'),
    ));

    // AUTOSAVE (no save click): after a 1s lull the draft persists itself
    await until('autosave persisted the typed settings', () => savedNode()?.settings?.text === 'Hello Distro');
    expect(savedNode().reference, 'node reference persisted').toBe(HEADING);
    expect(savedNode().settings, 'settings persisted (seed + edit)').toEqual({ text: 'Hello Distro', level: 2 });
    await until('dirty cleared by autosave', () => q('[data-dirty]') === null);
    // …and the frame it all happened in is the same one: rebuilding is for a module the realm
    // does not hold, not for every save
    expect(buildOf(), 'the preview was never rebuilt for any of this').toBe(build);
  });

  it('the draft is saved by the workbench, not by a panel: closing the tree keeps it saving', async () => {
    // Autosave used to be an effect inside the tree panel, which made persistence a property of a
    // piece of UI — and a closed panel is GONE from the dock's layout, module and all. The draft
    // then stopped being written with nothing to show for it: the dirty dot lived in that same
    // panel and left with it.
    const treeTab = [...rootEl.querySelectorAll('.dv-tab')]
      .find((tab) => tab.textContent.includes('Tree'));
    click(treeTab.querySelector('.dv-default-tab-action'));
    await until('the tree panel is gone', () => q('[data-tree]') === null);

    const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set;
    const type = (text) => {
      const input = q('[data-settings-form="node-1"] textarea[data-field="text"]');
      setValue.call(input, text);
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    };
    type('Saved with the tree closed');
    await until('the draft still reaches the disk', () =>
      savedNode()?.settings?.text === 'Saved with the tree closed');
    // back to what the rest of this file expects on disk — and a second write with no tree panel
    type('Hello Distro');
    await until('and keeps reaching it', () => savedNode()?.settings?.text === 'Hello Distro');

    // bring it back for the tests after this one (the dock re-creates a closed panel on request)
    dom.window.dispatchEvent(new dom.window.CustomEvent('mosetta-ui:dock-focus', { detail: { slot: 'tree' } }));
    await until('the tree panel is back', () => q('[data-tree]') !== null);
  });

  it('settings ssr toggle: branch opt-out persisted, uncheck cleans the doc', async () => {
    // node-level SSR opt-out (SSR epic stage 4): the settings checkbox writes `ssr:false`
    // into the node doc; unchecking removes the field (docs stay noise-free)
    const ssrToggle = q('[data-settings-ssr="node-1"]');
    expect(ssrToggle, 'ssr opt-out checkbox present on a non-root node').toBeTruthy();
    ssrToggle.click(); // native click(): toggles checked + fires the change React listens for
    await until('ssr:false persisted by autosave', () => savedNode()?.ssr === false);
    q('[data-settings-ssr="node-1"]').click();
    await until('unchecking removes the field', () => savedNode() && !('ssr' in savedNode()));
  });

  it('Ctrl+Z steps the draft back, Ctrl+Shift+Z forward — and a form field keeps its own keys', async () => {
    // the toolbar mirrors the stacks: steps behind us → undo lit; nothing undone yet → redo gray
    expect(q('[data-action="undo"]').disabled, 'undo is offered — the history holds steps').toBe(false);
    expect(q('[data-action="redo"]').disabled, 'redo is gray — nothing was undone').toBe(true);

    // the last recorded step is the ssr UNCHECK (the test above) — its undo brings ssr:false back.
    // First, the same chord born inside a form input must do NOTHING: fields own their native
    // undo, so a leak here would show up as a SECOND step back (unchecked checkbox below).
    const chord = (init) => new dom.window.KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, ...init });
    q('[data-settings-form="node-1"] textarea[data-field="text"]').dispatchEvent(chord());

    dom.window.document.body.dispatchEvent(chord());
    await until('exactly one step back: the ssr opt-out returned', () => q('[data-settings-ssr="node-1"]').checked);
    await until('the redo button lights up with the parked step', () => q('[data-action="redo"]').disabled === false);
    // both directions live in the DOCUMENT: after the lull the draft on disk holds the redo list
    await until('and the undone step is parked on disk', () =>
      Array.isArray(JSON.parse(fs.readFileSync(draftFile, 'utf8')).redo));

    dom.window.document.body.dispatchEvent(chord({ shiftKey: true }));
    await until('redo takes it forward again', () => !q('[data-settings-ssr="node-1"]').checked);

    // the buttons drive the very same session methods the chords do
    click(q('[data-action="undo"]'));
    await until('the undo button steps back too', () => q('[data-settings-ssr="node-1"]').checked);
    click(q('[data-action="redo"]'));
    await until('and the redo button steps forward', () => !q('[data-settings-ssr="node-1"]').checked);
    await until('the redo button goes gray again — the list is spent', () => q('[data-action="redo"]').disabled === true);
    await until('and the disk is back to the clean field', () =>
      savedNode() && !('ssr' in savedNode()) && !('redo' in JSON.parse(fs.readFileSync(draftFile, 'utf8'))));
  });

  it('previewToken: draft served as an isolated real-page shell on its real path', async () => {
    // previewToken on the page's REAL path serves the draft shell (full new plumbing:
    // runner → router isolate → verdict → ssr isolate)
    const previewHtml = await (await fetch(`/sandbox?previewToken=sandbox.${draftId}`)).text();
    expect(previewHtml.includes('Hello Distro'), 'preview shell embeds the saved draft doc').toBe(true);
    expect(previewHtml.includes('__mosettaPreview'), 'preview shell carries the realm mark').toBe(true);
    expect(previewHtml.includes('/system.js') && previewHtml.includes('systemjs-module'),
      'preview shell boots the real runtime (script-facet loader + entries)').toBe(true);
    expect(previewHtml.includes('EventSource'), 'no livereload inside the preview shell').toBe(false);
    expect((await fetch('/sandbox?previewToken=sandbox.draft-nosuch')).status, 'unknown draft → 404').toBe(404);
  });

  it('conflict: a foreign save breaks the chain — fork carries my copy into a fresh draft', async () => {
    // ANOTHER WRITER: bump the stored chain directly on disk — exactly the state a successful
    // save from a second tab leaves behind
    const foreign = JSON.parse(fs.readFileSync(draftFile, 'utf8'));
    foreign.seq = (foreign.seq ?? 1) + 1;
    fs.writeFileSync(draftFile, JSON.stringify(foreign));

    // a local edit → the autosave walks into the 412 → CONFLICT parks the saving, the modal rises
    const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set;
    const type = (text) => {
      const input = q('[data-settings-form="node-1"] textarea[data-field="text"]');
      setValue.call(input, text);
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    };
    type('Mine after the clash');
    const modal = () => dom.window.document.querySelector('[data-test-id="conflict-modal"]');
    await until('the conflict modal is up', () => modal() !== null);
    expect(q('[data-dirty]'), 'the local work is still unsaved — and says so').toBeTruthy();

    // FORK: the LOCAL copy (edit included) survives under a fresh identity, the session moves on
    const draftsDir = path.dirname(draftFile);
    const before = new Set(fs.readdirSync(draftsDir));
    click(dom.window.document.querySelector('[data-test-id="conflict-fork-button"]'));
    await until('a new draft file appeared', () => fs.readdirSync(draftsDir).some((f) => !before.has(f)));
    const fresh = fs.readdirSync(draftsDir).find((f) => !before.has(f));
    draftId = fresh.slice(0, -'.json'.length);
    draftFile = path.join(draftsDir, fresh);
    await until('the modal is gone', () => modal() === null);
    await until('the tree header follows the new identity', () => rootEl.innerHTML.includes(`sandbox · ${draftId.slice(0, 8)}`));
    const forked = JSON.parse(fs.readFileSync(draftFile, 'utf8'));
    expect(forked.seq, 'the fork restarts the write chain').toBe(1);
    expect(savedNode()?.settings?.text, 'my edit rode along into the forked draft').toBe('Mine after the clash');

    // …and the saving is un-parked: the next edit reaches the NEW draft over the new chain
    click(q('[data-node-id="node-1"]'));
    await until('the settings form follows the selection', () => q('[data-settings-form="node-1"] textarea[data-field="text"]') !== null);
    type('Hello Distro');
    await until('the follow-up edit lands in the fork', () => savedNode()?.settings?.text === 'Hello Distro');
    expect(JSON.parse(fs.readFileSync(draftFile, 'utf8')).seq, 'the chain continues from the fork').toBe(2);
  });

  it('conflict: roll back surrenders the local edit and adopts the stored draft', async () => {
    // the other writer strikes again — this time their content matters: rollback must ADOPT it
    const foreign = JSON.parse(fs.readFileSync(draftFile, 'utf8'));
    foreign.seq += 1;
    const foreignNode = (function find(node) {
      return node.id === 'node-1' ? node : (node.children ?? []).reduce((hit, child) => hit ?? find(child), undefined);
    })(foreign);
    foreignNode.settings.text = 'Theirs, saved elsewhere';
    fs.writeFileSync(draftFile, JSON.stringify(foreign));

    const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set;
    const input = q('[data-settings-form="node-1"] textarea[data-field="text"]');
    setValue.call(input, 'Mine, to be surrendered');
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    const modal = () => dom.window.document.querySelector('[data-test-id="conflict-modal"]');
    await until('the conflict modal is up again', () => modal() !== null);

    click(dom.window.document.querySelector('[data-test-id="conflict-rollback-button"]'));
    await until('the modal is gone', () => modal() === null);
    expect(q('[data-dirty]'), 'nothing left unsaved — the local edit was surrendered').toBeNull();
    expect(rootEl.innerHTML.includes(`sandbox · ${draftId.slice(0, 8)}`), 'same draft identity').toBe(true);
    // the adopted doc IS the stored one, chain position included: the next edit continues it
    click(q('[data-node-id="node-1"]'));
    await until('the settings form shows the adopted content', () =>
      q('[data-settings-form="node-1"] textarea[data-field="text"]')?.value === 'Theirs, saved elsewhere');
    setValue.call(q('[data-settings-form="node-1"] textarea[data-field="text"]'), 'Hello Distro');
    q('[data-settings-form="node-1"] textarea[data-field="text"]').dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await until('the next save continues the adopted chain', () =>
      savedNode()?.settings?.text === 'Hello Distro' && JSON.parse(fs.readFileSync(draftFile, 'utf8')).seq === foreign.seq + 1);
  });

  it('a second draft opens its OWN canvas tab — and the tree follows whichever was touched', async () => {
    // the fork left the ORIGINAL draft behind on disk; editing it must not evict the forked
    // draft from its canvas — the browser-tab logic gives it a SECOND canvas with its own session
    const draftsDir = path.dirname(draftFile);
    otherId = fs.readdirSync(draftsDir)
      .map((f) => f.slice(0, -'.json'.length))
      .find((id) => id !== draftId);
    expect(otherId, 'the pre-fork draft is still listed on disk').toBeTruthy();

    dom.window.dispatchEvent(new dom.window.CustomEvent('mosetta-ui:dock-focus', { detail: { slot: 'pages' } }));
    await expandRoute('sandbox');
    await until('the other draft row is listed', () => q(`[data-page="sandbox"] [data-draft-id="${otherId}"] [data-action="open"]`) !== null);
    click(q(`[data-page="sandbox"] [data-draft-id="${otherId}"] [data-action="open"]`));

    const canvasTabs = () => [...rootEl.querySelectorAll('.dv-tab')].filter((t) => t.textContent.startsWith('Canvas'));
    await until('a SECOND canvas tab appeared beside the first', () => canvasTabs().length === 2);
    await until('the tree follows the freshly opened draft', () => rootEl.innerHTML.includes(`sandbox · ${otherId.slice(0, 8)}`));

    // bring the FIRST canvas forward — the tree follows back: a session per canvas, the ACTIVE
    // one speaks (dock-focus rather than a synthetic tab click: dockview activates tabs on
    // pointerdown, which jsdom cannot fake faithfully)
    dom.window.dispatchEvent(new dom.window.CustomEvent('mosetta-ui:dock-focus', { detail: { slot: 'canvas' } }));
    await until('the tree follows back to the first canvas', () => rootEl.innerHTML.includes(`sandbox · ${draftId.slice(0, 8)}`));

    // …and the address bar knows both open drafts — the reload story starts here
    await until('the address carries both canvases', () => {
      const search = dom.window.location.search;
      return search.includes(`__sandbox__${draftId}`) && search.includes(`__sandbox__${otherId}`);
    });
  });

  it('the settings anchor to the last SELECTION, and a hover only washes the tree', async () => {
    // Two canvases, two sessions. The ACTIVE facade follows the pointer (a hover activates a
    // session), so the settings hold the hub's SELECTION facade instead: they keep showing the
    // element last PICKED — in whichever canvas — until a pick happens elsewhere. The tree keeps
    // following the active canvas, and additionally echoes the inspector's hover as a pale wash.
    // A workbench that still DOCKS a settings panel keeps the forms there (the canvas popover
    // steps aside while one is mounted) — the panel is the host whose anchor spans canvases, so
    // this scenario opens it the way an author would: arranged beside the canvas.
    dom.window.dispatchEvent(new dom.window.CustomEvent('mosetta-ui:dock-arrange', { detail: { primary: 'canvas', companions: ['tree', 'palette', 'settings'] } }));
    await until('the settings panel is docked', () => [...rootEl.querySelectorAll('.dv-tab')].some((t) => t.textContent === 'Settings'));
    await until('the canvas popover stepped aside for it', () => q('[data-test-id="canvas-settings"]') === null);
    // Canvas 1 is on screen (the previous test focused it back); pick node-1 in ITS session
    click(q('[data-node-id="node-1"]'));
    await until('the settings show the picked node of the FIRST draft', () =>
      q(`[data-settings-form="node-1"][data-settings-draft="${draftId}"]`) !== null);

    // bring the SECOND canvas forward the user's way — edit on its (already open) draft finds
    // the tab; the ACTIVE session switches with it, and the tree follows…
    dom.window.dispatchEvent(new dom.window.CustomEvent('mosetta-ui:dock-focus', { detail: { slot: 'pages' } }));
    await expandRoute('sandbox');
    await until('the other draft row is listed', () => q(`[data-page="sandbox"] [data-draft-id="${otherId}"] [data-action="open"]`) !== null);
    click(q(`[data-page="sandbox"] [data-draft-id="${otherId}"] [data-action="open"]`));
    await until('the tree follows the second canvas', () => rootEl.innerHTML.includes(`sandbox · ${otherId.slice(0, 8)}`));
    // …while the settings do NOT: the anchor stays with the pick made in the first draft
    expect(q(`[data-settings-form="node-1"][data-settings-draft="${draftId}"]`),
      'switching canvases is not a selection — the panel keeps its subject').toBeTruthy();

    // the inspector's hover, in the second canvas: the tree wears a pale wash on that row…
    await connectFakePreview([]);
    agentPort.postMessage({ t: 'hover', nodeId: 'node-1' });
    await until('the hovered row is washed pale in the tree', () => q('[data-node-id="node-1"][data-hovered]') !== null);
    // …and neither the selection nor the settings moved for a pointer passing by
    expect(q('[data-node-id="node-1"][data-selected]'), 'hover is not a selection in the second draft').toBeNull();
    expect(q(`[data-settings-form="node-1"][data-settings-draft="${draftId}"]`),
      'the settings still show the FIRST draft\'s pick').toBeTruthy();
    agentPort.postMessage({ t: 'hover', nodeId: null });
    await until('the wash leaves with the pointer', () => q('[data-node-id="node-1"][data-hovered]') === null);

    // a PICK in the second canvas is a selection — the anchor moves, the settings follow
    agentPort.postMessage({ t: 'pick', nodeId: 'node-1' });
    await until('the settings re-anchor to the second draft', () =>
      q(`[data-settings-form="node-1"][data-settings-draft="${otherId}"]`) !== null);

    // ONE blue block per workspace: back in the first canvas, it sees the anchor living in the
    // second and SURRENDERS its own blue selection — quietly, without stealing the anchor back
    dom.window.dispatchEvent(new dom.window.CustomEvent('mosetta-ui:dock-focus', { detail: { slot: 'canvas' } }));
    await until('the tree follows the first canvas back', () => rootEl.innerHTML.includes(`sandbox · ${draftId.slice(0, 8)}`));
    await until('its blue selection surrendered to the pick in the second', () => q('[data-node-id][data-selected]') === null);
    expect(q(`[data-settings-form="node-1"][data-settings-draft="${otherId}"]`),
      'and the surrender moved no anchor — the settings kept the real pick').toBeTruthy();

    // the canvas in FRONT keeps the focus: it was brought forward on purpose, so the pointer
    // passing over it borrows nothing — and its leave must not hand the tree to the canvas of the
    // selection, which sits hidden behind it
    await connectFakePreview([]);
    agentPort.postMessage({ t: 'hover', nodeId: 'node-1' });
    // the pale wash is the proof the hover LANDED (postMessage is a macrotask)
    await until('the hover reached the first canvas — its tree row washed pale', () =>
      q('[data-node-id="node-1"][data-hovered]') !== null
      && rootEl.innerHTML.includes(`sandbox · ${draftId.slice(0, 8)}`));
    q('[data-canvas="sandbox"]').dispatchEvent(new dom.window.MouseEvent('pointerout', {
      bubbles: true,
      relatedTarget: dom.window.document.body,
    }));
    await new Promise((r) => setTimeout(r, 50));
    expect(rootEl.innerHTML.includes(`sandbox · ${draftId.slice(0, 8)}`),
      'at rest the tree stays on the canvas in front').toBe(true);
    expect(q(`[data-settings-form="node-1"][data-settings-draft="${otherId}"]`),
      'and the settings still show the real pick').toBeTruthy();
  });

  it('a THIRD draft (another page) gets a third canvas — the occupied ones are not touched', async () => {
    // the exact shape of the field report: two busy canvases, edit on a draft open nowhere —
    // it must NOT appear in either existing canvas
    const canvasTabs = () => [...rootEl.querySelectorAll('.dv-tab')].filter((t) => t.textContent.startsWith('Canvas'));
    expect(canvasTabs().length, 'two busy canvases to start from').toBe(2);

    dom.window.dispatchEvent(new dom.window.CustomEvent('mosetta-ui:dock-focus', { detail: { slot: 'pages' } }));
    await expandRoute('meta');
    click(q('[data-page="meta"] [data-rev="1"] [data-action="duplicate"]'));
    await until('a THIRD canvas appeared', () => canvasTabs().length === 3);
    await until('the tree follows the fresh draft of the other page', () => rootEl.innerHTML.includes('meta · '));

    // the first canvas still holds its own sandbox draft — nothing was evicted
    dom.window.dispatchEvent(new dom.window.CustomEvent('mosetta-ui:dock-focus', { detail: { slot: 'canvas' } }));
    await until('the first canvas still shows ITS draft', () => rootEl.innerHTML.includes(`sandbox · ${draftId.slice(0, 8)}`));

    // tidy: the extra canvases leave the story the way a user would take them out
    while (canvasTabs().length > 1) {
      canvasTabs()[canvasTabs().length - 1].querySelector('.dv-default-tab-action')
        .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 25));
    }
    await until('one canvas remains', () => canvasTabs().length === 1);
    // …and the address follows the closures
    await until('the address sheds the closed canvases', () => {
      const search = dom.window.location.search;
      return search.includes(`__sandbox__${draftId}`) && !search.includes('__meta__') && !search.includes(`__sandbox__${otherId}`);
    });
    // the closed canvases' sessions RETIRE from the hub: the tree lands on the canvas that is
    // left, and the settings fall back with the anchor — their subject died with its canvas and
    // no pick has happened since, so they show the placeholder, not a dead canvas's world
    await until('the tree follows the remaining canvas', () => rootEl.innerHTML.includes(`sandbox · ${draftId.slice(0, 8)}`));
    await until('the settings fell back to the placeholder', () => q('[data-settings-empty]') !== null);
  });

  it('publish: edited page went live', async () => {
    // publish the draft → it becomes version 2, live flips on disk, the list refetches itself
    // (the pages tab first: it sits behind the tree in the top-left row)
    dom.window.dispatchEvent(new dom.window.CustomEvent('mosetta-ui:dock-focus', { detail: { slot: 'pages' } }));
    await expandRoute('sandbox');
    await until('the (forked) draft row is listed', () =>
      q(`[data-page="sandbox"] [data-draft-id="${draftId}"] [data-action="publish"]`) !== null);
    // the panel is FROZEN from the click until the refetched listing is back — no second action
    // on a row that is about to change. Watched, not polled: a fast store thaws it within a poll
    let froze = false;
    const panel = q('[data-test-id="pages-panel"]');
    const watch = new dom.window.MutationObserver(() => {
      if (panel.hasAttribute('data-frozen')) froze = true;
    });
    watch.observe(panel, { attributes: true, attributeFilter: ['data-frozen'] });
    click(q(`[data-page="sandbox"] [data-draft-id="${draftId}"] [data-action="publish"]`));
    await until('the pages panel froze', () => froze || panel.hasAttribute('data-frozen'));
    watch.disconnect();
    await until('version 2 published in the UI', () =>
      q('[data-page="sandbox"] [data-rev="2"]')?.getAttribute('data-status') === 'published');
    await until('and it thawed with the refetched listing', () => q('[data-test-id="pages-panel"][data-frozen]') === null);
    const meta = JSON.parse(fs.readFileSync(path.join(contentRoot, 'pages', 'sandbox', 'page.json'), 'utf8'));
    expect(meta, 'live flipped on disk').toEqual({ live: 2, versions: { 1: 'archived', 2: 'published' } });
    expect(fs.existsSync(draftFile), 'the draft became a version — its file is gone').toBe(false);
    // the canvas that held the draft now shows the revision it became — read-only, so no
    // autosave can bring the published draft back
    await until('the canvas reopened the draft as the published revision', () =>
      rootEl.innerHTML.includes('published r2 — read-only'));
    // …and its settings LOOK read-only: a block picked there shows its form disabled, every control
    dom.window.dispatchEvent(new dom.window.CustomEvent('mosetta-ui:dock-focus', { detail: { slot: 'tree' } }));
    await until('the tree shows the revision', () => q('[data-node-id="node-1"]') !== null);
    click(q('[data-node-id="node-1"]'));
    await until('the revision\'s form is mounted', () => q('[data-settings-form="node-1"] textarea[data-field="text"]') !== null);
    expect(q('[data-settings-form="node-1"]').closest('fieldset')?.disabled, 'the settings sit in a disabled fieldset').toBe(true);
    expect(q('[data-settings-form="node-1"] textarea[data-field="text"]').matches(':disabled'), 'the block\'s own field is disabled too').toBe(true);
    // …and the tree edits nothing either: rows select, but offer no move and no removal
    expect(q('[data-test-id="tree"][data-tree-readonly]'), 'the tree knows it shows a revision').not.toBeNull();
    expect(q('[data-test-id="tree-move-button"]'), 'no move button on any row').toBeNull();
    expect(q('[data-test-id="tree-remove-button"]'), 'no remove button on any row').toBeNull();
  });

  it('dock arrangement rides the address bar as a compact readable parameter', async () => {
    const paramOf = () => new dom.window.URLSearchParams(dom.window.location.search).get('workbench');
    await until('the ?workbench= parameter landed (the write is debounced)', () => paramOf() !== null);
    // the parameter names the whole open editing set (the canvas matches as the authored panel
    // OR through the reference dictionary — both spell "canvas")
    await until('and it names the open editing set', () => {
      const value = paramOf();
      return value !== null && ['tree', 'palette', 'canvas', 'settings', 'pages'].every((id) => value.includes(id));
    });
    expect(dom.window.location.search.includes('%'), 'nothing percent-encodes — the address stays readable').toBe(false);
  });

  it('every tab row carries the editor\'s "+" — a fresh BLANK tab in that row', async () => {
    // the button is editor content in the dock's tabActions slot; a click opens a new tab in ITS
    // OWN row, rendering the same `empty` slot the emptied-out dock shows — message + Pages
    const plus = q('[data-test-id="new-tab-button"]');
    expect(plus, 'the + rides the tabActions slot into the tab row').toBeTruthy();
    const plusGroup = plus.closest('.dv-groupview');

    click(plus);
    await until('a fresh blank tab appeared in the clicked row', () =>
      [...plusGroup.querySelectorAll('.dv-tab')].some((t) => t.textContent === 'New tab'));
    await until('and it renders the empty-slot content', () =>
      plusGroup.querySelector('[data-test-id="workbench-empty"]') !== null);

    // the blank tab's Pages button is the same door the empty overlay offers
    click(plusGroup.querySelector('[data-test-id="workbench-empty-pages-button"]'));
    await until('pages came forward', () => q('[data-page="sandbox"]') !== null);

    // tidy up: the blank tab leaves the story the way a user would take it out
    const blank = [...rootEl.querySelectorAll('.dv-tab')].find((t) => t.textContent === 'New tab');
    blank.querySelector('.dv-default-tab-action').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await until('the blank tab closed', () =>
      [...rootEl.querySelectorAll('.dv-tab')].every((t) => t.textContent !== 'New tab'));
  });

  it('closing every tab is not a soft lock: the empty slot offers the way back', async () => {
    // the dock renders its `empty` children over the dead grid; the workbench puts its
    // explanation + Pages button there (workbenchEmpty module)
    while (rootEl.querySelector('.dv-tab')) {
      rootEl.querySelector('.dv-tab .dv-default-tab-action')
        .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 10));
    }
    await until('the empty module took the grid\'s place', () => q('[data-test-id="workbench-empty"]') !== null);
    click(q('[data-test-id="workbench-empty-pages-button"]'));
    await until('pages is back on screen', () => q('[data-page="sandbox"]') !== null);
    await until('and the empty state is gone', () => q('[data-test-id="workbench-empty"]') === null);
  });

  it('preview realm: live dockview inside the preview, only the canvas stub breaks the chain', async () => {
    // PREVIEW REALM (useIsPreviewMode via the shell flag): the WORKBENCH previews ITSELF —
    // the dock renders LIVE (iframe isolation makes self-instantiation safe; the observed
    // absence of recursion), and the chain is broken at exactly ONE point: the canvas inside
    // the preview realm refuses to spawn a nested preview (no iframe-in-iframe)
    dom.window.__mosettaPreview = true;
    const previewRootEl = globalThis.document.createElement('div');
    previewRootEl.id = 'preview-root';
    previewRootEl.setAttribute('data-modules-holder', HOLDER);
    globalThis.document.body.appendChild(previewRootEl);
    await mountRoot({ loader, distro, rootEl: previewRootEl, page: {
      id: 'meta',
      reference: page.reference,
      pattern: '/meta',
      children: [
        {
          id: 'meta-dock',
          reference: '_ns_mosetta-ui_t_component_n_dock_v_0_0_1',
          settings: {
            storageKey: 'meta',
            panels: [
              { id: 'a', child: 'meta-canvas', title: 'A', dock: 'center' },
              { id: 'b', child: 'meta-none', title: 'B', dock: 'left' },
            ],
          },
          children: [
            { id: 'meta-canvas', reference: '_ns_mosetta-editor_t_component_n_canvas_v_0_0_1', children: [] },
          ],
        },
      ],
    } });
    await until('dock renders LIVE in the preview realm', () => previewRootEl.querySelectorAll('.dv-dockview').length > 0);
    expect(previewRootEl.innerHTML.includes('dv-tab'), 'dockview tabs mounted inside the preview').toBe(true);
    await until('canvas stub breaks the chain', () => previewRootEl.querySelector('[data-canvas-preview-stub]') !== null);
    expect(previewRootEl.querySelectorAll('iframe').length, 'no nested preview iframe — the ONLY breaker').toBe(0);
    dom.window.__mosettaPreview = false;
  });
});
