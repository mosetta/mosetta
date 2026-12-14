// The FULL editing loop through the workbench shell (the sidebar, the pages tree, the editor
// with its tabs over the tree and the canvas), in a browser-like env:
//   + draft  → createPageDraft opens the session (auto-open with the returned doc)
//   insert   → a "+" opens the block picker; a pick loads the module, SEEDS defaultSettings(), node lands
//              in the tree (root = insertion target), selected
//   preview  → canvas renders the draft with the REAL BlueprintNodeRenderer (seeded text visible)
//   settings → the canvas popover hosts the node's `.editor.tsx` form (loaded through the protocol);
//              typing updates the session draft → canvas re-renders live
//   save     → savePageDraft writes the DRAFT revision to the provider's disk
//   publish  → pagesPanel flips the revision live (meta on disk)
// All content IO hits an ISOLATED tmp contentRoot — the repo's pages are never touched.
import { COLD_BUILD_TIMEOUT } from '../harness/coldBuild.mjs';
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
import { createTileLoader } from '@mosetta/runtime/tile-loader';
import { formatTileId, parseBlueprintRef } from '@mosetta/runtime/naming';
import { tileScopeClass } from '@mosetta/react/internal';
import { artifactKeyOf } from '../../../build/src/moduleName.mjs';
import { createFileModuleLoader } from '../harness/fileLoader.mjs';
import { freePort } from '../harness/freePort.mjs';
import { mountRoot } from '../harness/mountRoot.mjs';
import { nodeBinding } from '../harness/buildBinding.mjs';
import { devEditorSession } from '../harness/devEditorSession.mjs';
import { editorId, EDITOR_VERSION, KIT_VERSION } from '../harness/editorVersion.mjs';
import { withLatestTools } from '../../../server/src/versionAlignment';
import { tileDescriptorsOf } from '../../../server/src/scriptEntries';
import { readThreeTierCatalogFromDir } from '../helpers/threeTierFixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', 'fixtures', 'editorapp');
const distro = path.join(root, 'dist', 'public');

/** the page as the server hands it over: its tools (the editor's root and shell) at their latest */
const asServed = (page) => withLatestTools(page, tileDescriptorsOf(readThreeTierCatalogFromDir(distro)));
const require = createRequire(import.meta.url);
const HEADING = `@mosetta/ui-kit-react@${KIT_VERSION}/heading/component`;
const TEXT = `@mosetta/ui-kit-react@${KIT_VERSION}/text/component`;
const CARD = `@mosetta/ui-kit-react@${KIT_VERSION}/card/component`;
const DOCK = `@mosetta/ui-kit-react@${KIT_VERSION}/dock/component`;
const BUTTON = `@mosetta/ui-kit-react@${KIT_VERSION}/button/component`;
const MAIN = '@fixture/editorapp@0.0.1/main/component';
const FALLBACK = '@fixture/editorapp@0.0.1/fallback/component';
const PLAIN = '@fixture/editorapp@0.0.1/plain/component';
const HOLDER = '__mosettaModules__';

describe('workbench e2e (draft → insert → configure → preview → autosave → publish)', () => {
  let contentRoot = '';
  let dev = null;
  let dom = null;
  let rootEl = null;
  let page = null;
  let loader = null;
  let moduleLoader = null;
  let draftFile = '';
  let draftId = '';
  let otherId = '';
  const agentCommands = [];
  let agentPort = null;
  let session = null;
  let originalFetch = null;
  let browserFetch = null;
  let paletteRoleRequests = 0;
  let paletteRoleResponses = 0;
  let docFetchCount = 0;
  let docFetchDelayMs = 0;
  let holdDraftRead = null;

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

  // the shell's pieces: the canvas in front (every open tab keeps its canvas mounted), the tab
  // row, the sidebar's way to the pages
  const frontCanvas = () => q('[data-test-id="workbench-canvas"][data-front]');
  const tabs = () => [...rootEl.querySelectorAll('[data-test-id="workbench-tab"]')];
  const tabLabels = () => tabs().map((t) => t.querySelector('.workbench__tab-label').textContent);
  const view = () => q('[data-test-id="workbench"]')?.getAttribute('data-view');
  const goPages = () => click(q('[data-test-id="workbench-nav-pages"]'));
  const openParam = () => new dom.window.URLSearchParams(dom.window.location.search).get('open') ?? '';
  /** the tree header's words for a draft: its name of words from the file, else the id's first eight */
  const shown = (page, id) => {
    try {
      const { title } = JSON.parse(fs.readFileSync(path.join(contentRoot, 'pages', page, 'drafts', `${id}.json`), 'utf8'));
      return `${page} · ${title ?? id.slice(0, 8)}`;
    } catch {
      return `${page} · ${id.slice(0, 8)}`;
    }
  };

  /**
   * The pages view shows ROUTES; drafts and revisions live behind the versions button of the
   * route row. The expansion is the panel's own state and survives leaving for the editor.
   */
  async function expandRoute(name) {
    await until(`route ${name} is listed`, () => q(`[data-test-id="pages-route"][data-page="${name}"]`) !== null);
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
    // the greeting must come FROM the canvas's own frame: with several canvases mounted, each
    // editor only listens to its own contentWindow — so the fake presents the FRONT canvas's,
    // with postMessage intercepted to catch the answered channel
    const frameWindow = frontCanvas().querySelector('iframe').contentWindow;
    frameWindow.postMessage = (_message, options) => {
      agentPort = options.transfer[0];
    };
    greeting.source = frameWindow;
    dom.window.dispatchEvent(greeting);
    await until('the canvas handed the agent a channel', () => agentPort !== null);
    // …and took it for its own: the port is handed out during the message handler, the state that
    // says the link is live lands with the render after it
    await until('the canvas is on the channel', () => frontCanvas().querySelector('[data-overlay-connected]') !== null);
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
    // the workbench's own pages (Home, the list, the editor) — the dev server answers their documents
    fs.cpSync(path.join(root, 'pages'), path.join(contentRoot, 'pages'), { recursive: true });
    fs.mkdirSync(path.join(contentRoot, 'pages', 'sandbox', 'versions'), { recursive: true });
    fs.writeFileSync(
      path.join(contentRoot, 'pages', 'sandbox', 'page.json'),
      JSON.stringify({ scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published' } }),
    );
    fs.writeFileSync(path.join(contentRoot, 'pages', 'sandbox', 'versions', '1.json'), JSON.stringify({
      id: 'sandbox',
      reference: MAIN,
      pattern: '/sandbox',
      fallback: FALLBACK,
      // a card with a child in its NAMED slot: the outline must show that child under a titled
      // section, not inline with the default-slot ones
      children: [{
        id: 'card',
        reference: CARD,
        settings: { title: 'Card', description: '' },
        children: [{
          id: 'badge',
          reference: TEXT,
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
      JSON.stringify({ scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published' } }),
    );
    fs.writeFileSync(path.join(contentRoot, 'pages', 'meta', 'versions', '1.json'), JSON.stringify({
      id: 'meta',
      reference: MAIN,
      pattern: '/meta',
      fallback: FALLBACK,
      children: [{
        id: 'meta-dock',
        reference: DOCK,
        settings: { storageKey: 'meta', panels: [{ id: 'a', child: 'meta-a', title: 'A', dock: 'center' }] },
        children: [],
      }],
    }));

    // ONE port: dev brings up workerd with static, render AND the content channel —
    // the editor needs exactly the channel, so the test drives the real dev, not a harness provider
    dev = await startDev({ ...nodeBinding, root, port: PORT, contentRoot, write: true, typecheck: false });

    originalFetch = globalThis.fetch;
    session = await devEditorSession(dev, originalFetch.bind(globalThis));
    browserFetch = async (input, init) => {
      const parsed = new URL(input instanceof Request ? input.url : input, WORKER_ORIGIN);
      const { pathname } = parsed;
      const isDocFetch = parsed.searchParams.get('__mosetta_doc') === '1';
      if (isDocFetch) {
        docFetchCount += 1;
        if (docFetchDelayMs > 0) await new Promise((r) => setTimeout(r, docFetchDelayMs));
      }
      if (pathname.startsWith('/api/server-action/') && pathname.endsWith('/loadPageDraft') && holdDraftRead) {
        await holdDraftRead;
      }
      const paletteRoles = pathname.startsWith('/api/server-action/') && pathname.endsWith('/paletteRoles');
      if (paletteRoles) paletteRoleRequests += 1;
      const response = await session.fetch(input, init);
      if (paletteRoles) paletteRoleResponses += 1;
      return response;
    };
    globalThis.fetch = browserFetch;

    // mounted here, past the server: led the way the server leads it (versionAlignment.ts)
    page = asServed(JSON.parse(fs.readFileSync(path.join(distro, 'pages', 'draft.json'), 'utf8')));
    assert.ok(JSON.stringify(page).includes(`@mosetta/editor@${EDITOR_VERSION}/workbench`), 'the fixture page holds the workbench shell');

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

    moduleLoader = createFileModuleLoader({ base: pathToFileURL(distro).href.replace(/\/?$/, '/'), config: page.settings && page.settings.versions });

    const collect = (node, acc) => {
      if (node?.reference) acc.add(node.reference);
      for (const c of node.children || []) collect(c, acc);
      return acc;
    };
    const refs = collect(page, new Set());
    if (page.fallback) refs.add(page.fallback);
    const fullRef = (ref) => {
      const parsed = parseBlueprintRef(ref);
      return parsed ? formatTileId(parsed) : ref;
    };
    loader = createTileLoader(moduleLoader, (ref) => pathToFileURL(path.join(distro, artifactKeyOf(fullRef(ref)))).href);
    await Promise.all([...refs].map((ref) => loader.load(ref)));

    // `prepare` makes the client router live: a move fetches the next page's document
    // from the dev server and loads its modules here, the way the browser bootstrap would
    globalThis[HOLDER] = {
      getModule: (ref) => loader.get(ref),
      loadModule: (ref) => loader.load(ref),
      prepare: async (tree) => {
        const wanted = collect(tree, new Set());
        if (tree.fallback) wanted.add(tree.fallback);
        await Promise.all([...wanted].map((ref) => loader.load(ref)));
      },
    };
    // the router scrolls on a move; jsdom has no layout to scroll
    dom.window.scrollTo = () => undefined;
    rootEl = globalThis.document.getElementById('root');
    rootEl.setAttribute('data-modules-holder', HOLDER);
    await mountRoot({ moduleLoader, loader, distro, rootEl, page });
  }, COLD_BUILD_TIMEOUT);

  afterAll(async () => {
    // SIGKILL: workerd occasionally survives SIGTERM and its stdio pipes then keep node alive forever
    if (globalThis.fetch === browserFetch) globalThis.fetch = originalFetch;
    await dev?.shutdown();
    try { fs.rmSync(contentRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('@ui:workbench.shell.home-and-routes the shell mounts on Home; the pages view lists the routes as a tree at its own address', async () => {
    await until('the shell mounted', () => q('[data-test-id="workbench"]') !== null);
    expect(view(), 'Home first').toBe('home');
    expect(q('[data-test-id="workbench-home"]'), 'the project card').toBeTruthy();
    expect(q('[data-test-id="workbench-canvas"]'), 'no canvas until a page is opened').toBeNull();
    await until('paletteRoles answered on Home', () => paletteRoleResponses > 0);
    expect(paletteRoleRequests, 'the shell and Home share one paletteRoles request').toBe(1);
    goPages();
    await until('the pages view lists sandbox in the tree', () =>
      q('[data-test-id="workbench-main"] [data-test-id="pages-tree"] [data-page="sandbox"]') !== null);
    expect(view()).toBe('list');
    expect(dom.window.location.pathname, 'the list has its own address').toBe('/draft/pages');
  });

  it('@ui:workbench.distributions.catalog-and-live-blocks distributions: the kits as cards, one opened is a wall of its blocks shown live', async () => {
    click(q('[data-test-id="workbench-nav-distributions"]'));
    await until('the distributions view, its cards', () => view() === 'distributions' && q('[data-test-id="distribution-card"]') !== null);
    expect(dom.window.location.pathname, 'at its own address').toBe('/draft/palettes');
    const card = q('[data-test-id="distribution-card"][data-distribution="@mosetta/ui-kit-react"]');
    expect(card.textContent, 'what the kit calls itself, what it brings').toMatch(/UI kit.*everyday blocks/s);
    expect(card.querySelector('.distributions__cover img'), 'its cover').toBeTruthy();
    expect(q('[data-test-id="distribution-card"][data-distribution="@mosetta/editor"]'), 'the editor is a tool, not a kit').toBeNull();
    click(card);
    await until('its blocks, one card each', () => q(`[data-test-id="distributions"][data-opened="@mosetta/ui-kit-react"] [data-test-id="distribution-block"][data-component="${HEADING}"]`) !== null);
    expect(new dom.window.URLSearchParams(dom.window.location.search).get('palette'), 'the opened one in the address').toBe('@mosetta/ui-kit-react');
    await until('the heading shown live, as its editor facet declares it', () =>
      q(`[data-test-id="distribution-block"][data-component="${HEADING}"][data-specimen="ready"] .distributions__stage`)?.textContent.length > 0);

    // a block's card opens its page: the block live, its own form beside it, its variants below
    click(q(`[data-test-id="distribution-block"][data-component="${HEADING}"]`));
    const form = () => q('[data-test-id="block-settings-form"] textarea[data-field="text"]');
    await until('the heading\'s page, its form mounted', () =>
      q(`[data-test-id="block-page"][data-component="${HEADING}"][data-block-page="ready"]`) !== null && form() !== null);
    expect(new dom.window.URLSearchParams(dom.window.location.search).get('block'), 'the block in the address').toBe('heading');
    await until('the heading on the stage', () => q('[data-test-id="block-stage"]')?.textContent.includes('Heading'));
    expect([...rootEl.querySelectorAll('[data-test-id="block-variant"]')].map((v) => v.getAttribute('data-variant')), 'Default, then what the facet declares')
      .toEqual(['Default', 'Level 1', 'Level 3', 'Level 4']);
    await until('every variant live', () => q('[data-test-id="block-variant"][data-variant="Level 4"] .block-page__variant-stage')?.textContent === 'A small heading');
    // the playground: what the form changes, the stage shows — and nothing else hears of it
    const setText = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set;
    setText.call(form(), 'Played with');
    form().dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await until('the stage follows the form', () => q('[data-test-id="block-stage"]').textContent.includes('Played with'));
    expect(q('[data-test-id="block-changed"]'), 'the variant marked changed').toBeTruthy();
    expect(q('[data-test-id="block-reset"]').disabled, 'something to reset').toBe(false);
    click(q('[data-test-id="block-variant"][data-variant="Level 1"]'));
    await until('a variant picked goes to the stage and the form', () => q('[data-test-id="block-stage"] h1')?.textContent === 'The page title'
      && form().value === 'The page title');
    expect(q('[data-test-id="block-changed"]'), 'as declared').toBeNull();
    // taken away as a BLOCK: the editor's own clipboard envelope — what a paste on a page places
    let clipText = '';
    for (const nav of [dom.window.navigator, globalThis.navigator]) {
      Object.defineProperty(nav, 'clipboard', { configurable: true, value: { writeText: (text) => { clipText = text; return Promise.resolve(); } } });
    }
    click(q('[data-test-id="block-copy-block"]'));
    await until('the block on the clipboard', () => clipText.includes('mosetta:blocks'));
    const [copiedBlock] = JSON.parse(clipText).blocks;
    expect(copiedBlock.reference, 'the block itself').toBe(HEADING);
    expect(copiedBlock.settings, 'as it stands on the stage').toMatchObject({ text: 'The page title', level: 1 });
    // …or as JSON, for its developer — which a page does not take for words
    click(q('[data-test-id="block-copy-variant"]'));
    await until('the variant as JSON', () => clipText.startsWith('{\n  "name": "Level 1"'));
    expect(JSON.parse(clipText), 'what differs from the defaults').toEqual({ name: 'Level 1', settings: { text: 'The page title', level: 1 } });
    click(q('[data-test-id="block-page-back"]'));
    await until('back to the wall', () => q('[data-test-id="distributions"][data-opened="@mosetta/ui-kit-react"]') !== null);
    click(q('[data-test-id="distributions-back"]'));
    await until('back to the cards', () => q('[data-test-id="distributions"]:not([data-opened])') !== null);
    goPages();
    await until('the pages view again', () => q('[data-test-id="workbench-main"] [data-test-id="pages-tree"] [data-page="sandbox"]') !== null);
  });

  it('@ui:workbench.pages.tree-revisions-and-publish pages tree: a click on the row unfolds its versions; the canvas and the new tab are reached by words', async () => {
    const row = () => q('[data-test-id="pages-tree"] [data-page="sandbox"] [data-action="toggle-versions"]');
    expect(row(), 'in the tree the row toggles, it does not open').toBeTruthy();
    expect(q('[data-page="sandbox"] [data-test-id="pages-expander"]'), 'folded at first').toBeNull();
    click(row());
    await until('the row unfolded its versions', () => q('[data-page="sandbox"] [data-test-id="pages-expander"]') !== null);
    expect(row().getAttribute('data-tooltip'), 'the first revision is free of a disclosure tooltip').toBeNull();
    expect(row().querySelector('button[data-action="toggle"]').getAttribute('aria-label')).toBe('Hide versions');
    // the row's own words: Edit (the canvas), Open (the live page in a new tab), New draft, Delete
    const actions = q('[data-page="sandbox"] [data-test-id="pages-route-actions"]');
    expect([...actions.querySelectorAll('[data-action]')].map((b) => `${b.getAttribute('data-action')}:${b.textContent}`))
      .toEqual(['edit:Edit', 'open-live:Open', 'duplicate:New draft', 'delete-page:Delete']);
    const live = actions.querySelector('[data-test-id="pages-route-open"]');
    expect(live.tagName, 'the live page opens as a link').toBe('A');
    expect(live.getAttribute('href'), 'at the page\'s own route').toBe('/sandbox');
    expect(live.getAttribute('target')).toBe('_blank');
    // a version row: Clone and Open (its preview in a new tab), as words too
    const revision = q('[data-page="sandbox"] [data-test-id="pages-publish-row"][data-rev="1"]');
    expect([...revision.querySelectorAll('[data-test-id="pages-row-actions"] [data-action]')].map((b) => `${b.getAttribute('data-action')}:${b.textContent}`))
      .toEqual(['duplicate:Clone', 'open-new:Open']);
    // a preview opens by its key alone: through the host, which makes it (dev leads straight on)
    expect(revision.querySelector('[data-action="open-new"]').getAttribute('href'), 'the preview of that very revision')
      .toBe('/__mosetta__/preview/open?previewToken=sandbox.r1&path=%2Fsandbox');
    expect(revision.querySelector('[data-action="open-new"]').getAttribute('target')).toBe('_blank');
    expect(q('[data-test-id="workbench-canvas"]'), 'nothing opened in a canvas along the way').toBeNull();
    click(row());
    await until('a second click folds them back', () => q('[data-page="sandbox"] [data-test-id="pages-expander"]') === null);
  });

  it('@ui:workbench.pages.tree-revisions-and-publish duplicate of the published revision: the draft opens in the editor — a tab over the tree and the canvas', async () => {
    // duplicate on the publish row → createPageDraft (fresh random id) → the workspace opens the
    // returned doc in a fresh tab, the editor comes into view
    await expandRoute('sandbox');
    click(q('[data-page="sandbox"] [data-rev="1"] [data-action="duplicate"]'));
    await until('session opened on the new draft', () => q('[data-edited-page="sandbox"]') !== null);
    await until('the editor came into view with one tab', () => view() === 'editor' && tabs().length === 1);
    expect(q('[data-tree]'), 'the tree beside the canvas').toBeTruthy();
    // the draft's identity comes from the store: exactly one file under drafts/
    const draftsDir = path.join(contentRoot, 'pages', 'sandbox', 'drafts');
    const files = fs.readdirSync(draftsDir).filter((f) => f.endsWith('.json'));
    expect(files.length, 'one draft file appeared').toBe(1);
    draftId = files[0].slice(0, -'.json'.length);
    draftFile = path.join(draftsDir, files[0]);
    expect(rootEl.innerHTML.includes(shown('sandbox', draftId)), 'treeView header shows page + draft id').toBe(true);
    // the tab wears the ROUTE and the version, the address names the page and the draft
    await until('the tab wears the route and the draft', () => tabLabels()[0]?.startsWith('/sandbox · '));
    expect(dom.window.location.pathname).toBe('/draft/pages/sandbox');
    expect(new dom.window.URLSearchParams(dom.window.location.search).get('draft')).toBe(draftId);
  });

  it('@ui:workbench.shell.tabs-and-history opening an already-open draft brings its tab forward instead of opening a second one', async () => {
    goPages();
    await until('the list is in view', () => view() === 'list');
    await expandRoute('sandbox');
    await until('the draft row is listed', () => q(`[data-page="sandbox"] [data-draft-id="${draftId}"] [data-action="open"]`) !== null);
    // the draft row too has its words: Clone, and Open as a preview in a new tab
    const draftRow = q(`[data-page="sandbox"] [data-draft-id="${draftId}"]`);
    expect([...draftRow.querySelectorAll('[data-test-id="pages-row-actions"] [data-action]')].map((b) => b.getAttribute('data-action')),
      'the words first, the glyphs (publish, discard) after').toEqual(['duplicate', 'open-new', 'publish', 'delete']);
    expect(draftRow.querySelector('[data-action="open-new"]').getAttribute('href')).toBe(`/__mosetta__/preview/open?previewToken=sandbox.${draftId}&path=%2Fsandbox`);
    // "Edit" on the row opens the NEWEST draft — the one already open: its tab comes forward, no second tab
    click(q('[data-page="sandbox"] [data-test-id="pages-route-edit"]'));
    await until('Edit brought the editor into view', () => view() === 'editor');
    expect(tabs().length, 'the same tab').toBe(1);
    goPages();
    await until('the list is back', () => view() === 'list');
    await expandRoute('sandbox');
    click(q(`[data-page="sandbox"] [data-draft-id="${draftId}"] [data-action="open"]`));
    await until('the editor is back in front', () => view() === 'editor');
    expect(tabs().length, 'the same tab, not a second one').toBe(1);
    expect(q('[data-edited-page="sandbox"]'), 'and the open draft stays open').toBeTruthy();
  });

  it('@ui:workbench.tree.slots-and-reorder tree: every slot gets its own titled section — the default one included', () => {
    const section = q('[data-slot="footer"]');
    expect(section, 'the outline titles the named slot').toBeTruthy();
    expect(section.textContent).toBe('#footer');
    expect(q('[data-test-id="tree-slot-row"][data-slot="default"][data-slot-of="sandbox"]'),
      'and the default slot is titled the same way').toBeTruthy();
    const pad = (sel) => Number(/(\d+)px/.exec(q(sel).getAttribute('style'))?.[1] ?? 0);
    expect(pad('[data-node-id="badge"]'), 'the slot child sits under its section, not next to the card')
      .toBeGreaterThan(pad('[data-node-id="card"]'));
  });

  it('@ui:workbench.canvas.preview-sandbox canvas: isolated preview iframe opened through the host onto /sandbox?previewToken=sandbox.<draftId>', async () => {
    // the canvas is an ISOLATED PREVIEW IFRAME on the page's REAL path + previewToken, naming the
    // agent to attach — derived from the canvas's OWN reference, so the preview gets the agent of
    // this very editor build. A preview opens by its key alone: the frame goes through the host,
    // which makes the key and leads on to the page with it (dev leads straight on).
    // matched in parts: jsdom's selector engine does not handle "&" inside an exact attribute match
    const src = () => q('[data-canvas="sandbox"] iframe')?.getAttribute('data-preview-src') ?? '';
    await until('canvas shows the preview iframe', () => src().startsWith('/__mosetta__/preview/open?'));
    const opened = new URL(src(), 'http://dev');
    expect(Object.fromEntries(opened.searchParams)).toEqual({ previewToken: `sandbox.${draftId}`, path: '/sandbox', editorBridge: `@mosetta/editor@${EDITOR_VERSION}/previewBridge` });
    // and the pointer-transparent overlay it draws selection on, still empty (no agent report yet)
    expect(q('[data-canvas="sandbox"] .canvas-view__overlay'), 'selection overlay layer present').toBeTruthy();
  });

  it('@ui:workbench.canvas.viewport-presets canvas: the viewport switch draws the preview at Desktop, Tablet or Mobile width, remembers the choice, and the inspector follows the new frame', async () => {
    const canvas = '[data-canvas="sandbox"]';
    // the canvas root carries the page's name and the preset it is drawn at
    const view = () => q(`.canvas-view[data-canvas="sandbox"]`);
    const switcher = () => q(`${canvas} [data-test-id="canvas-viewport-switch"]`);
    const overlay = () => q(`${canvas} [data-test-id="inspector"]`);
    const outline = () => q(`${canvas} [data-test-id="inspector-select-box"][data-outline-node="card"]`);
    const kept = () => dom.window.localStorage.getItem('mosetta:editor:canvas-viewport');
    // one line per radio: which, checked or not, and whether Tab reaches it
    const choice = () => [...switcher().querySelectorAll('[role="radio"]')]
      .map((radio) => `${radio.dataset.viewport}:${radio.getAttribute('aria-checked')}:${radio.tabIndex}`).join(' ');
    const box = (x, y, width, height) => ({ id: 'card', reference: CARD, depth: 0, x, y, width, height });
    const measureOn = async (viewport, at) => {
      agentPort.postMessage({ t: 'geometry', boxes: [at], slots: [], viewport, scroll: { x: 0, y: 0 } });
      await until(`measured on a ${viewport.width}px frame`, () => !overlay().hasAttribute('data-overlay-stale'));
    };

    expect(switcher().getAttribute('role'), 'a radiogroup').toBe('radiogroup');
    expect(choice(), 'Desktop is drawn to start, and is the group\u2019s one stop for Tab').toBe('desktop:true:0 tablet:false:-1 mobile:false:-1');
    expect(view().getAttribute('data-viewport')).toBe('desktop');
    expect(view().classList.contains('canvas-view--device'), 'no device frame on Desktop').toBe(false);
    expect(kept(), 'the default is not a choice: nothing is kept yet').toBeNull();
    // the frame and the overlay share ONE sheet: every number the preview reports is drawn from
    // the frame's own corner, whatever width a preset gives the frame
    const sheet = q(`${canvas} .canvas-view__sheet`);
    expect(sheet.querySelector(':scope > iframe.canvas-view__frame'), 'the frame in the sheet').toBeTruthy();
    expect(sheet.querySelector(':scope > .canvas-view__overlay'), 'and the inspector\u2019s overlay over it').toBeTruthy();
    expect(sheet.parentElement.classList.contains('canvas-view__scroll'), 'the sheet in the stage\u2019s room').toBe(true);

    await connectFakePreview([], [box(20, 20, 700, 100)]);
    agentPort.postMessage({ t: 'pick', nodeId: 'card' });
    await until('the block is selected', () => outline() !== null);
    expect(outline().getAttribute('style'), 'the frame is where the preview said, on the wide frame').toContain('translate(20px, 20px)');
    expect(outline().style.width).toBe('700px');

    // MOBILE: the frame becomes a phone, 390 wide
    agentCommands.length = 0;
    click(q(`${canvas} [data-viewport="mobile"]`));
    await until('Mobile drawn', () => view().getAttribute('data-viewport') === 'mobile');
    expect(view().classList.contains('canvas-view--device'), 'in a device\u2019s frame').toBe(true);
    expect(view().style.getPropertyValue('--canvas-device-width'), 'the frame\u2019s width comes from the preset').toBe('390px');
    expect(choice(), 'checked, and now the group\u2019s stop for Tab').toBe('desktop:false:-1 tablet:false:-1 mobile:true:0');
    expect(kept(), 'the choice is kept').toBe('mobile');
    expect(overlay().hasAttribute('data-overlay-stale'), 'the boxes on hand describe the wide frame: nothing is drawn until the page is measured on this one').toBe(true);
    await until('the agent is asked to measure again', () => agentCommands.some((command) => command.t === 'measure'));
    expect(outline().getAttribute('data-outline-node'), 'the block is still the selection through the switch').toBe('card');
    await measureOn({ width: 390, height: 560 }, box(10, 8, 370, 60));
    expect(outline().getAttribute('style'), 'the frame is where the block is on the phone').toContain('translate(10px, 8px)');
    expect(outline().style.width).toBe('370px');

    // TABLET: 768 wide
    click(q(`${canvas} [data-viewport="tablet"]`));
    await until('Tablet drawn', () => view().getAttribute('data-viewport') === 'tablet');
    expect(view().style.getPropertyValue('--canvas-device-width')).toBe('768px');
    expect(kept()).toBe('tablet');
    expect(overlay().hasAttribute('data-overlay-stale'), 'waiting again: the phone\u2019s boxes are not the tablet\u2019s').toBe(true);
    await measureOn({ width: 768, height: 560 }, box(24, 30, 600, 90));
    expect(outline().getAttribute('style'), 'the frame is where the block is on the tablet').toContain('translate(24px, 30px)');
    expect(outline().style.width).toBe('600px');

    // DESKTOP: the stage\u2019s own width again — and a choice like the others, kept as such
    click(q(`${canvas} [data-viewport="desktop"]`));
    await until('Desktop drawn', () => view().getAttribute('data-viewport') === 'desktop');
    expect(view().classList.contains('canvas-view--device')).toBe(false);
    expect(view().style.getPropertyValue('--canvas-device-width'), 'no width of the frame\u2019s own').toBe('');
    expect(kept()).toBe('desktop');
    expect(choice()).toBe('desktop:true:0 tablet:false:-1 mobile:false:-1');

    // back to the wide frame and its root for the tests after this one
    await measureOn({ width: 800, height: 600 }, box(20, 20, 700, 100));
    agentPort.postMessage({ t: 'pick', nodeId: null });
    await until('a click on nothing clears the selection', () => q('[data-node-id][data-selected]') === null);
    click(q('[data-node-id="sandbox"]'));
    await until('the root is selected again', () => q('[data-node-id="sandbox"][data-selected]') !== null);
    dom.window.localStorage.removeItem('mosetta:editor:canvas-viewport');
  });

  it('@ui:workbench.canvas.inspector-selection a freshly opened document selects its root, and every click in the inspector picks a block', async () => {
    expect(q('[data-node-id="sandbox"][data-selected]'), 'the root is the selection to start with').toBeTruthy();
    await connectFakePreview([], [
      { id: 'card', reference: CARD, depth: 0, x: 20, y: 20, width: 300, height: 100 },
      { id: 'badge', reference: TEXT, depth: 1, x: 30, y: 60, width: 100, height: 30 },
    ]);
    agentPort.postMessage({ t: 'pick', nodeId: 'card' });
    await until('the first pick selected the block', () => q('[data-node-id="card"][data-selected]') !== null);
    // the settings wait behind the button in the size chip: the block is picked, nothing covers the page
    expect(q('[data-test-id="canvas-settings"]'), 'no settings until asked for').toBeNull();
    // the block's form is its module's, on its way: the card waits unseen (no header in one place
    // first and the whole form in another later) while the button turns — then shows once, whole.
    // Watched as it happens: a loaded module makes the wait short, a busy run makes polls late
    const seen = { card: false, button: false };
    const watch = new dom.window.MutationObserver(() => {
      if (q('[data-test-id="canvas-settings"][data-settings-loading]')) seen.card = true;
      if (q('[data-outline-corner="card"] [data-test-id="inspector-settings-button"][data-loading]')) seen.button = true;
    });
    watch.observe(rootEl, { subtree: true, childList: true, attributes: true });
    click(q('[data-outline-corner="card"] [data-test-id="inspector-settings-button"]'));
    await until('the button opens them', () => q('[data-test-id="canvas-settings"]') !== null);
    await until('the card shows once its form arrived', () => q('[data-test-id="canvas-settings"]:not([data-settings-loading])') !== null);
    watch.disconnect();
    expect(seen.card, 'unseen while the form loads').toBe(true);
    expect(seen.button, 'the button turns meanwhile').toBe(true);
    expect(q('[data-test-id="canvas-settings"] .settings__form-host').childElementCount, 'with the form in it').toBeGreaterThan(0);
    expect(q('[data-test-id="canvas-settings-version"]').textContent, 'the head names where the block comes from').toMatch(/^@mosetta\/ui-kit-react@\d+\.\d+\.\d+$/);
    expect(q('[data-test-id="canvas-settings-version"]').hasAttribute('data-newer'), 'the dev server holds one version: nothing newer').toBe(false);
    await until('the button stopped turning', () => q('[data-outline-corner="card"] [data-test-id="inspector-settings-button"][data-loading]') === null);
    // open settings no longer stand between the author and the next block: a pick is a pick, and
    // it turns the settings off
    agentPort.postMessage({ t: 'pick', nodeId: 'badge' });
    await until('the next pick selected the other block at once', () => q('[data-node-id="badge"][data-selected]') !== null);
    expect(q('[data-test-id="canvas-settings"]'), 'the settings are off').toBeNull();
    expect(q('[data-outline-corner="badge"] [data-test-id="inspector-settings-button"][aria-pressed="false"]')).toBeTruthy();
    // putting them away is not stepping out of the selection
    click(q('[data-outline-corner="badge"] [data-test-id="inspector-settings-button"]'));
    await until('opened for this one', () => q('[data-test-id="canvas-settings"]') !== null);
    click(q('[data-test-id="canvas-settings-close"]'));
    await until('the settings went away', () => q('[data-test-id="canvas-settings"]') === null);
    expect(q('[data-node-id="badge"][data-selected]'), 'the block stays selected').toBeTruthy();
    // and nothing is remembered: back to the card, whose settings were open before — they stay off
    agentPort.postMessage({ t: 'pick', nodeId: 'card' });
    await until('the card is selected again', () => q('[data-node-id="card"][data-selected]') !== null);
    expect(q('[data-test-id="canvas-settings"]'), 'off, as for any block just selected').toBeNull();
    // back to the root for the tests after this one, the way they expect the draft to start
    agentPort.postMessage({ t: 'pick', nodeId: null });
    await until('a click on nothing clears the selection', () => q('[data-node-id][data-selected]') === null);
    click(q('[data-node-id="sandbox"]'));
    await until('the root is selected again', () => q('[data-node-id="sandbox"][data-selected]') !== null);
  });

  it('@ui:workbench.canvas.inspector-selection a prefab\'s own block is picked as itself: framed by its own box, seen and never removed from here', async () => {
    // the preview expands a prefab node into its blocks, `<prefabNode>/<block>` — the fake plays a
    // card expanded that way (the canvas does not need the prefab's tree to frame one)
    await connectFakePreview([], [
      { id: 'card', reference: 'prefab', depth: 0, x: 20, y: 20, width: 300, height: 100 },
    ]);
    agentPort.postMessage({
      t: 'geometry',
      boxes: [{ id: 'card', reference: 'prefab', depth: 0, x: 20, y: 20, width: 300, height: 100 }],
      parts: [{ id: 'card/brand', reference: BUTTON, depth: 1, x: 30, y: 30, width: 80, height: 24 }],
      slots: [],
      viewport: { width: 800, height: 600 },
      scroll: { x: 0, y: 0 },
    });
    agentPort.postMessage({ t: 'hover', nodeId: 'card', part: 'card/brand' });
    await until('the hover frames the block, not the whole prefab', () => q('[data-test-id="inspector-hover-box"][data-outline-node="card/brand"]') !== null);
    agentPort.postMessage({ t: 'pick', nodeId: 'card', part: 'card/brand' });
    await until('the block is the selection', () => q('[data-test-id="inspector-select-box"][data-outline-node="card/brand"]') !== null);
    expect(q('[data-outline-corner="card/brand"] [data-test-id="inspector-remove-button"]'), 'the prefab\'s, not the page\'s to remove').toBeNull();
    expect(q('[data-test-id^="inspector-add-"]'), 'nothing is added next to it — it stands in the prefab').toBeNull();
    // with Ctrl the prefab node is the unit, as before
    agentPort.postMessage({ t: 'pick', nodeId: 'card', part: 'card/brand', ctrl: true });
    await until('a Ctrl-pick takes the prefab node', () => q('[data-node-id="card"][data-multi-selected]') !== null);
    click(q('[data-node-id="sandbox"]'));
    await until('the root is selected again', () => q('[data-node-id="sandbox"][data-selected]') !== null);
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

  it('@ui:workbench.canvas.block-picker-insert insert: a "+" opens the blocks beside it, and a pick puts the block there', async () => {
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

  it('@ui:workbench.canvas.block-picker-insert block picker: a provider branch folds away, and remembers being folded', async () => {
    await openPicker();
    // the block inserted last leads the list — the few blocks one reaches for again and again
    expect(inPicker(`[data-branch="recently used"] [data-component="${HEADING}"][data-recent]`), 'the heading just inserted is first').toBeTruthy();
    expect(inPicker('[data-branch]').getAttribute('data-branch'), 'above every other branch').toBe('recently used');
    // a branch is a distribution, at the version it offers (one deployed here: no choice to make)
    const branch = '[data-branch="@mosetta/ui-kit-react"]';
    expect(inPicker(`${branch} [data-component="${HEADING}"]`), 'the branch starts open').toBeTruthy();
    // found by shape and colour before a word is read: the block's icon on its row, the
    // distribution's icon and name on its branch (its namespace and version quieter beside)
    expect(inPicker(`${branch} [data-component="${HEADING}"] img.block-picker__icon`).getAttribute('src'))
      .toMatch(/\/heading\/component\.icon\.[0-9a-f]{10}\.svg$/);
    expect(inPicker(`${branch} .block-picker__branch-title`).textContent).toBe('UI kit');
    expect(inPicker(`${branch} .block-picker__branch-id`).textContent, 'its namespace and version beside').toBe(`@mosetta/ui-kit-react@${KIT_VERSION}`);
    expect(inPicker(`${branch} [data-test-id="palette-branch-version"]`), 'one version deployed: nothing to choose').toBeNull();
    expect(inPicker(`${branch} img.block-picker__branch-icon`), 'the kit\'s own icon').toBeTruthy();
    click(inPicker(`${branch} [data-action="toggle-branch"]`));
    await until('the branch folded', () => inPicker(`${branch} [data-component="${HEADING}"]`) === null);
    expect(inPicker(`${branch}[data-collapsed]`), 'and says so').toBeTruthy();
    // an arrangement of the workbench, like the dock's own layout — never content
    expect(dom.window.localStorage.getItem('mosetta-editor:palette-collapsed'))
      .toContain('@mosetta/ui-kit-react');
    click(inPicker(`${branch} [data-action="toggle-branch"]`));
    await until('and opens again', () => inPicker(`${branch} [data-component="${HEADING}"]`) !== null);
    await closePicker();
  });

  it('@ui:workbench.canvas.block-picker-insert block picker: the search forgives typos and the other keyboard layout, in one flat list', async () => {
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

  it('@ui:workbench.canvas.block-picker-insert block picker: holding a component shows it, rendered from its own defaults', async () => {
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
    expect(bubble().closest(`.${tileScopeClass(editorId('component', 'canvas'))}`),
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
    const plainRow = inPicker(`[data-component="${PLAIN}"]`);
    expect(plainRow.getAttribute('data-has-editor'), 'the demo app\'s plain block ships no editor facet').toBe('false');
    plainRow.dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 400)); // twice the hold, and then some
    expect(bubble(), 'nothing declared, nothing shown').toBeNull();
    plainRow.dispatchEvent(new dom.window.MouseEvent('mouseout', { bubbles: true, relatedTarget: rootEl }));
    await closePicker();
  });

  it('@ui:workbench.canvas.block-picker-insert block picker: a page root is not a block, and is not offered as one', async () => {
    await openPicker();
    // the build marks the facet that imported defineRootComponentSide; a root takes the page's
    // tree as a prop and can never be someone's child, so the list leaves it out
    expect(inPicker(`[data-component="${MAIN}"]`),
      'the demo app\'s root module is not offered').toBeNull();
    expect(inPicker(`[data-component="${FALLBACK}"]`),
      'a fallback IS ui like any other, and stays').toBeTruthy();
    // the tooling's own blocks (markInternalTile — the editor's panels and its fallback) stay
    // out too, whatever definer made them
    expect(inPicker(`[data-component="${editorId('component', 'canvas')}"]`),
      'the editor\'s canvas is no block to place').toBeNull();
    expect(inPicker(`[data-component="${editorId('component', 'workbench')}"]`),
      'nor is the workbench shell').toBeNull();
    expect(inPicker(`[data-component="${editorId('component', 'hostFallback')}"]`),
      'nor is the editor\'s own fallback — a marked fallback stays out like a marked component').toBeNull();
    await closePicker();
  });

  it('@ui:workbench.canvas.block-picker-insert block picker: a preview that cannot be rendered says so', async () => {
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

  it('@ui:workbench.canvas.block-picker-insert a selected block offers a ghost on the pointer\'s side, and its filled slots none of their own', async () => {
    click(q('[data-node-id="node-1"]'));
    // node-1 is the card's only block; the card's slot holds it, so the card offers no ghost
    // inside — the place next to node-1 is how its ends are reached
    await connectFakePreview([
      { ownerId: 'card', slot: 'default', max: 'many', min: 0, filled: 1, x: 40, y: 160, area: { x: 20, y: 40, width: 400, height: 200 } },
    ], [
      { id: 'card', reference: CARD, depth: 0, x: 20, y: 40, width: 400, height: 200 },
      { id: 'node-1', reference: HEADING, depth: 1, x: 40, y: 100, width: 200, height: 40 },
    ]);
    // the pointer starts nowhere: the place after the block is offered
    await until('the ghost after the block', () => q('[data-add-point="card:default:1"]') !== null);
    expect(q('[data-add-point="card:default:0"]'), 'not the one before it, at the same time').toBeNull();
    // glued to the selection's frame: a tab hanging from its bottom edge, under the corner strip
    const ghost = q('[data-add-point="card:default:1"]');
    expect(ghost.getAttribute('aria-label')).toBe('add after heading');
    expect(ghost.closest('[data-outline-node="node-1"] .canvas-view__corner--bottom'), 'a tab on the frame\'s bottom edge').toBeTruthy();
    expect(ghost.textContent, 'saying it — the frame names the block').toBe('+Add below');

    // the pointer over the block's top half: the ghost above it instead — a segment of the corner
    // strip, beside the settings and the size, one piece with them
    agentPort.postMessage({ t: 'pointer', x: 100, y: 105, scroll: { x: 0, y: 0 } });
    await until('the ghost before the block', () => q('[data-add-point="card:default:0"]') !== null);
    expect(q('[data-add-point="card:default:1"]'), 'one side at a time').toBeNull();
    const strip = [...q('[data-outline-corner="node-1"]').children].map((el) => el.getAttribute('data-test-id'));
    expect(strip, 'ghost, settings, size, delete — the delete alone at the far end')
      .toEqual(['inspector-add-before-button', 'inspector-settings-button', 'inspector-size-tip', 'inspector-remove-button']);
    agentPort.postMessage({ t: 'pointer', x: 100, y: 138, scroll: { x: 0, y: 0 } });
    await until('and back below', () => q('[data-add-point="card:default:1"]') !== null);
  });

  it('@ui:workbench.canvas.action-bar-and-preview-links action bar: restart builds a fresh frame, full screen covers everything', async () => {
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

  it('@ui:workbench.canvas.inspector-selection inspector off: the preview is handed back to the page, and nothing offers a place', async () => {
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

  it('@ui:workbench.canvas.inspector-selection a click cancels the picked place first, and the selection only after it', async () => {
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

  it('@ui:workbench.canvas.inspector-selection a click on nothing in the preview clears the selection', async () => {
    click(q('[data-node-id="card"]'));
    await until('the card is selected', () => q('[data-node-id="card"][data-selected]') !== null);
    await connectFakePreview([]);
    agentPort.postMessage({ t: 'pick', nodeId: null });
    await until('and a click on the page background lets it go', () =>
      q('[data-node-id="card"][data-selected]') === null);
    click(q('[data-node-id="node-1"]')); // back to the node the following tests expect
  });

  it('@ui:workbench.canvas.inspector-selection Ctrl turns the pick yellow: branches select whole, and the modes exclude each other', async () => {
    // multi-selection (the substrate of copy/paste): same hover, same click, same tree — in
    // yellow. The modes are exclusive in the SESSION, so canvas and tree agree by construction.
    await connectFakePreview([], [
      { id: 'card', reference: CARD, depth: 0, x: 10, y: 10, width: 300, height: 200 },
      { id: 'node-1', reference: HEADING, depth: 1, x: 20, y: 40, width: 100, height: 40 },
    ]);
    // the owner's example starts from an ordinary blue selection — the page background first
    // steps out of whatever the previous step left selected…
    agentPort.postMessage({ t: 'pick', nodeId: null });
    agentPort.postMessage({ t: 'pick', nodeId: 'card' });
    await until('the ordinary selection is blue', () => q('[data-test-id="inspector-select-box"][data-outline-node="card"]') !== null);
    // …another block is picked at once: settings wait behind a button now, so there is no card a
    // click away would have to close first
    agentPort.postMessage({ t: 'pick', nodeId: 'node-1' });
    await until('a click on another block picks it', () => q('[data-test-id="inspector-select-box"][data-outline-node="node-1"]') !== null);
    agentPort.postMessage({ t: 'pick', nodeId: 'card' });
    await until('and back', () => q('[data-test-id="inspector-select-box"][data-outline-node="card"]') !== null);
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

  it('@ui:workbench.canvas.clipboard-and-delete copy puts a JSON envelope on the clipboard, paste brings the structure back as one step', async () => {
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

    // a block's VARIANT (the block page's "Copy as JSON") is no words for the page: refused,
    // with the way to the block itself — not pasted as a paragraph of braces
    const codePaste = new dom.window.Event('paste', { bubbles: true });
    codePaste.clipboardData = { getData: () => '{\n  "name": "Ghost",\n  "settings": {\n    "variant": "ghost"\n  }\n}' };
    dom.window.document.body.dispatchEvent(codePaste);
    await until('the code refused, the block\'s copy named', () => notice('refuse')?.textContent.includes('Copy block'));
    expect(q('[data-node-id="node-2"]'), 'nothing pasted').toBeNull();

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

  it('@ui:workbench.canvas.clipboard-and-delete a slot row can BE the selection: copy takes its children, cut empties it, paste refills it', async () => {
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

  it('@ui:workbench.tree.slots-and-reorder the move mode: the row\'s move button arms it, a purple tip in a gap lands it', async () => {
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

  it('@ui:workbench.canvas.clipboard-and-delete the selection carries its own delete — the root does not', async () => {
    const box = (id) => ({ id, reference: TEXT, depth: 1, x: 20, y: 40, width: 200, height: 120 });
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

  it('@ui:workbench.canvas.block-picker-insert the page\'s own ends hang off its first and last blocks, and a picked place gets room in the preview', async () => {
    click(q('[data-node-id="sandbox"]'));
    // with nothing selected the page's ends are offered: a tag on the first block's top edge, one
    // hanging from the last
    await connectFakePreview([], [
      { id: 'card', reference: CARD, depth: 0, x: 20, y: 40, width: 120, height: 60 },
    ]);
    const end = '[data-add-point="sandbox:default:1"]';
    const start = '[data-add-point="sandbox:default:0"]';
    await until('the end of the page is offered', () => q(end) !== null);
    expect(q(end).getAttribute('style'), 'a tag hanging from the last block').toContain('translate(20px, 100px)');
    agentPort.postMessage({ t: 'pointer', x: 50, y: 45, scroll: { x: 0, y: 0 } });
    await until('the pointer near the top offers the start instead', () => q(start) !== null && q(end) === null);

    // picking it NAMES the place, and the preview is asked to make room right there
    click(q(start));
    await until('the agent is asked for room', () => agentCommands.some((command) => command.t === 'landing'
      && command.at?.parentId === 'sandbox' && command.at.slot === 'default' && command.at.index === 0));
    expect(q('[data-slot-target]'), 'the page is no container: nothing green, the ghost said where').toBeNull();
    // the room arrives with the next measurement, as a node of its own — framed in violet
    agentPort.postMessage({
      t: 'geometry',
      boxes: [
        { id: '__mosettaLanding', reference: 'bridge', depth: 0, x: 0, y: 40, width: 800, height: 48 },
        { id: 'card', reference: CARD, depth: 0, x: 20, y: 88, width: 120, height: 60 },
      ],
      slots: [],
      viewport: { width: 800, height: 600 },
      scroll: { x: 0, y: 0 },
    });
    await until('the very spot is framed', () => q('[data-test-id="inspector-landing-box"]') !== null);
    expect(q('[data-test-id="inspector-landing-box"]').getAttribute('style')).toContain('translate(0px, 40px); width: 800px; height: 48px');

    agentPort.postMessage({ t: 'pick', nodeId: null });
    await until('the place is taken back, and the room with it', () =>
      q('[data-test-id="inspector-landing-box"]') === null
      && agentCommands.filter((command) => command.t === 'landing').at(-1)?.at === null);
    click(q('[data-node-id="node-1"]')); // back to the node the following tests expect
  });

  it('@ui:workbench.canvas.settings-and-autosave settings form + autosave: typing reaches the preview live, the frame is not rebuilt', async () => {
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

  it('@ui:workbench.tree.slots-and-reorder the tree steps aside from the canvas bar, and the draft keeps saving without it', async () => {
    // saving is the workbench's, not a panel's: the tree column hidden, typing still reaches the disk
    const toggle = () => frontCanvas().querySelector('[data-test-id="canvas-tree-toggle"]');
    const treeHidden = () => q('[data-test-id="workbench-tree"]').classList.contains('workbench__pane--hidden');
    click(toggle());
    await until('the tree column is hidden', () => treeHidden());

    const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set;
    const type = (text) => {
      const input = q('[data-settings-form="node-1"] textarea[data-field="text"]');
      setValue.call(input, text);
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    };
    type('Saved with the tree hidden');
    await until('the draft still reaches the disk', () =>
      savedNode()?.settings?.text === 'Saved with the tree hidden');
    // back to what the rest of this file expects on disk — and a second write with no tree shown
    type('Hello Distro');
    await until('and keeps reaching it', () => savedNode()?.settings?.text === 'Hello Distro');

    click(toggle());
    await until('the tree is back', () => !treeHidden());
  });

  it('@ui:workbench.canvas.settings-and-autosave settings ssr toggle: branch opt-out persisted, uncheck cleans the doc', async () => {
    // node-level SSR opt-out (SSR epic stage 4): the settings checkbox writes `ssr:false`
    // into the node doc; unchecking removes the field (docs stay noise-free)
    const ssrToggle = q('[data-settings-ssr="node-1"]');
    expect(ssrToggle, 'ssr opt-out checkbox present on a non-root node').toBeTruthy();
    ssrToggle.click(); // native click(): toggles checked + fires the change React listens for
    await until('ssr:false persisted by autosave', () => savedNode()?.ssr === false);
    q('[data-settings-ssr="node-1"]').click();
    await until('unchecking removes the field', () => savedNode() && !('ssr' in savedNode()));
  });

  it('@ui:workbench.canvas.settings-and-autosave settings come in tabs: what the block is, how it looks, everything else', async () => {
    await connectFakePreview([]);
    await until('settings form mounted', () => q('[data-settings-form="node-1"] textarea[data-field="text"]') !== null);
    const settings = () => q('[data-test-id="canvas-settings"]');
    const tabs = () => [...settings().querySelectorAll('[data-test-id="canvas-settings-tab"]')].map((tab) => tab.getAttribute('data-tab'));
    // the form leaves its fields unnamed (Main), the kit's styler names its own (Styles), the
    // editor's server-rendering flag is under Other — the editor's catalog, in its order
    await until('the three tabs the sections fill', () => tabs().join() === 'main,styles,other');
    expect(q('[data-settings-form="node-1"] [data-styler]').getAttribute('data-inspector-tab')).toBe('styles');
    expect(q('[data-settings-ssr="node-1"]').closest('[data-inspector-tab]').getAttribute('data-inspector-tab')).toBe('other');
    const shown = () => settings().querySelector('.canvas-view__settings-body').getAttribute('data-settings-tab');
    expect(shown(), 'the main tab first').toBe('main');
    click(settings().querySelector('[data-test-id="canvas-settings-tab"][data-tab="styles"]'));
    await until('the styles tab shows', () => shown() === 'styles');
    expect(dom.window.localStorage.getItem('mosetta:settings-tab'), 'and is the tab the next settings open on').toBe('styles');
    click(settings().querySelector('[data-test-id="canvas-settings-tab"][data-tab="main"]'));
    await until('back on main, for the tests after this one', () => shown() === 'main');
  });

  it('@ui:workbench.canvas.undo-redo Ctrl+Z steps the draft back, Ctrl+Shift+Z forward — and a form field keeps its own keys', async () => {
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

  it('@ui:workbench.canvas.preview-sandbox previewToken: draft served as an isolated real-page shell on its real path', async () => {
    // previewToken on the page's REAL path serves the draft shell (full new plumbing:
    // runner → router isolate → verdict → ssr isolate)
    const previewHtml = await (await fetch(`/sandbox?previewToken=sandbox.${draftId}`)).text();
    expect(previewHtml.includes('Hello Distro'), 'preview shell embeds the saved draft doc').toBe(true);
    expect(previewHtml.includes('__mosettaPreview'), 'preview shell carries the realm mark').toBe(true);
    expect(previewHtml.includes('/loader.js') && previewHtml.includes('mosetta-module'),
      'preview shell boots the real runtime (script-facet loader + entries)').toBe(true);
    expect(previewHtml.includes('EventSource'), 'no livereload inside the preview shell').toBe(false);
    expect((await fetch('/sandbox?previewToken=sandbox.draft-nosuch')).status, 'unknown draft → 404').toBe(404);
  });

  it('@ui:workbench.page-modules.inspect-and-rules the modules of the page: a tool of the shell over the canvas — what a reader fetches, weighed; the page\'s rules as draft steps', async () => {
    const canvas = '[data-canvas="sandbox"]';
    const toggle = () => q(`${canvas} [data-test-id="canvas-tool-toggle"][data-tool="workbench-tool-modules"]`);
    expect(toggle(), 'the shell\'s tool hangs a button on the canvas bar').not.toBeNull();
    expect(q(`${canvas} [data-test-id="canvas-tool"]`), 'nothing over the stage until asked').toBeNull();
    click(toggle());
    await until('the tool mounted over the stage', () => q(`${canvas} [data-test-id="canvas-tool"] [data-test-id="page-modules"]`) !== null);
    await until('the page read and weighed', () => q(`${canvas} [data-test-id="page-modules"]:not([data-busy])`) !== null
      && Number(q(`${canvas} [data-test-id="page-modules-first-visit"]`)?.getAttribute('data-bytes')) > 0);
    // the packages fold under one row that still says what they weigh; a total under the list
    const address = () => new dom.window.URLSearchParams(dom.window.location.search);
    expect(address().get('tool'), 'the address names the tool open over the document in front').toContain('workbench-tool-modules');
    expect(q(`${canvas} [data-test-id="page-modules-group"]`), 'the packages come folded').toBeNull();
    expect(Number(q(`${canvas} [data-test-id="page-modules-packages-weight"]`).getAttribute('data-bytes')), 'folded, they still weigh').toBeGreaterThan(0);
    expect(Number(q(`${canvas} [data-test-id="page-modules-total"]`).getAttribute('data-bytes')), 'the total under the list').toBeGreaterThan(0);
    click(q(`${canvas} [data-test-id="page-modules-packages"] [data-test-id="page-modules-toggle"]`));
    await until('the packages opened — and the address says so', () => q(`${canvas} [data-test-id="page-modules-group"]`) !== null
      && (address().get('tool-state') ?? '').split(',').includes('packages'));
    // a tree by package: the kit, opened on its blocks; a block, opened on its dependencies
    const kit = `${canvas} [data-test-id="page-modules-group"][data-group^="@mosetta/ui-kit-react@"]`;
    expect(q(`${kit} [data-test-id="page-modules-module"]`), 'a package comes folded').toBeNull();
    click(q(`${kit} [data-test-id="page-modules-toggle"]`));
    const heading = `${kit} [data-test-id="page-modules-module"][data-module="${HEADING}"]`;
    await until('the kit opened on its blocks', () => q(heading) !== null);
    click(q(`${heading} [data-test-id="page-modules-toggle"]`));
    await until('the heading opened on its dependencies', () => q(`${heading} [data-test-id="page-modules-dep"]`) !== null);
    expect(q(`${canvas} [data-test-id="page-modules-group"][data-kind="package"]`), 'and the packages it runs on').not.toBeNull();
    // a column orders the tree: the heaviest package first, and the other way on a second click
    const groupBytes = () => [...rootEl.querySelectorAll(`${canvas} [data-test-id="page-modules-group"] > .page-modules__line [data-bytes]`)]
      .map((el) => Number(el.getAttribute('data-bytes')));
    click(q(`${canvas} [data-test-id="page-modules-order"][data-order="size"]`));
    await until('ordered by size, the heaviest first', () => groupBytes().every((bytes, i, all) => i === 0 || all[i - 1] >= bytes));
    click(q(`${canvas} [data-test-id="page-modules-order"][data-order="size"]`));
    await until('…and the lightest first', () => groupBytes().every((bytes, i, all) => i === 0 || all[i - 1] <= bytes));
    expect(q(`${canvas} [data-test-id="page-modules-group"] > .page-modules__line--bar`), 'each row draws its share behind it').not.toBeNull();
    // the rules behind a row of their own
    click(q(`${canvas} [data-test-id="page-modules-rules"] [data-test-id="page-modules-toggle"]`));
    await until('the rules opened', () => q(`${canvas} [data-test-id="page-modules-rule"][data-built-in]`) !== null);
    expect(q(`${canvas} [data-test-id="page-modules-rule"][data-built-in]`).getAttribute('data-rule'), 'the built-in rule').toBe('@mosetta/*');

    // a rule of the page: a step of the draft, saved like any other
    const key = q(`${canvas} [data-test-id="page-modules-rule-key"]`);
    const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set;
    setValue.call(key, '@mosetta/di');
    key.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    click(q(`${canvas} [data-test-id="page-modules-rule-submit"]`));
    await until('the rule listed', () => q(`${canvas} [data-test-id="page-modules-rule"][data-rule="@mosetta/di"]`) !== null);
    const savedRules = () => JSON.parse(fs.readFileSync(draftFile, 'utf8')).settings?.versions?.shared ?? {};
    await until('the rule saved with the draft', () => savedRules()['@mosetta/di']?.version === 'highest');
    click(q(`${canvas} [data-test-id="page-modules-rule"][data-rule="@mosetta/di"] [data-test-id="page-modules-rule-remove"]`));
    await until('the rule gone', () => q(`${canvas} [data-test-id="page-modules-rule"][data-rule="@mosetta/di"]`) === null);
    await until('…and from the saved draft', () => savedRules()['@mosetta/di'] === undefined);

    click(q(`${canvas} [data-test-id="page-modules-close"]`));
    await until('the tool put away', () => q(`${canvas} [data-test-id="canvas-tool"]`) === null);
    await until('…and out of the address', () => address().get('tool') === null && address().get('tool-state') === null);
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
  });

  it('@ui:workbench.canvas.conflict-resolution conflict: a foreign save breaks the chain — fork carries my copy into a fresh draft', async () => {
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
    // workerd writes a .kj-tmp.*.json.partial before atomically publishing the draft file.
    const completedDrafts = () => fs.readdirSync(draftsDir).filter((file) => file.endsWith('.json'));
    const before = new Set(completedDrafts());
    click(dom.window.document.querySelector('[data-test-id="conflict-fork-button"]'));
    await until('a new draft file appeared', () => completedDrafts().some((f) => !before.has(f)));
    const fresh = completedDrafts().find((f) => !before.has(f));
    draftId = fresh.slice(0, -'.json'.length);
    draftFile = path.join(draftsDir, fresh);
    await until('the modal is gone', () => modal() === null);
    await until('the tree header follows the new identity', () => rootEl.innerHTML.includes(shown('sandbox', draftId)));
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

  it('@ui:workbench.canvas.conflict-resolution conflict: roll back surrenders the local edit and adopts the stored draft', async () => {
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
    expect(rootEl.innerHTML.includes(shown('sandbox', draftId)), 'same draft identity').toBe(true);
    // the adopted doc IS the stored one, chain position included: the next edit continues it
    click(q('[data-node-id="node-1"]'));
    await until('the settings form shows the adopted content', () =>
      q('[data-settings-form="node-1"] textarea[data-field="text"]')?.value === 'Theirs, saved elsewhere');
    setValue.call(q('[data-settings-form="node-1"] textarea[data-field="text"]'), 'Hello Distro');
    q('[data-settings-form="node-1"] textarea[data-field="text"]').dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await until('the next save continues the adopted chain', () =>
      savedNode()?.settings?.text === 'Hello Distro' && JSON.parse(fs.readFileSync(draftFile, 'utf8')).seq === foreign.seq + 1);
  });

  it('@ui:workbench.shell.tabs-and-history a second draft opens its OWN tab — and the tree follows whichever is in front', async () => {
    // the fork left the ORIGINAL draft behind on disk; editing it must not evict the forked
    // draft from its tab — the browser-tab logic gives it a SECOND tab with its own session
    const draftsDir = path.dirname(draftFile);
    otherId = fs.readdirSync(draftsDir)
      .map((f) => f.slice(0, -'.json'.length))
      .find((id) => id !== draftId);
    expect(otherId, 'the pre-fork draft is still listed on disk').toBeTruthy();

    // through the quick picker, not the Pages page: a list is another page of the workbench now,
    // and leaving the editor for it lets the canvases go — the picker is the way to another
    // document that keeps them
    click(q('[data-test-id="workbench-tab-new"]'));
    await until('the picker is open', () => q('[data-test-id="workbench-picker"]') !== null);
    const inPicker = (sel) => q(`[data-test-id="workbench-picker"] ${sel}`);
    await until('the picker lists sandbox', () => inPicker('[data-page="sandbox"]') !== null);
    if (!inPicker('[data-page="sandbox"] [data-test-id="pages-expander"]')) click(inPicker('[data-page="sandbox"] button[aria-expanded]'));
    await until('the other draft row is listed', () => inPicker(`[data-page="sandbox"] [data-draft-id="${otherId}"] [data-action="open"]`) !== null);
    click(inPicker(`[data-page="sandbox"] [data-draft-id="${otherId}"] [data-action="open"]`));

    await until('a SECOND tab appeared beside the first', () => tabs().length === 2);
    await until('the tree follows the freshly opened draft', () => rootEl.innerHTML.includes(shown('sandbox', otherId)));
    expect(q('[data-test-id="workbench-canvas"]:not([data-front]) [data-canvas="sandbox"]'),
      'the first canvas stays mounted behind the front one').toBeTruthy();

    // bring the FIRST tab forward — the tree follows back: a session per canvas, the one in
    // front speaks
    click(tabs()[0]);
    await until('the tree follows back to the first canvas', () => rootEl.innerHTML.includes(shown('sandbox', draftId)));

    // …and the address knows both open drafts — the reload story starts here
    await until('the address carries both tabs', () =>
      openParam().includes(`sandbox__${draftId}`) && openParam().includes(`sandbox__${otherId}`));
  });

  it('@ui:workbench.shell.tabs-and-history each canvas keeps its own settings card; a hover only washes the tree; one blue block per workspace', async () => {
    // Two tabs, two sessions. The settings card lives in the canvas beside the picked block, so
    // the card of the first draft is the first canvas's and stays its own while the second is
    // in front. The tree follows the canvas in front, and echoes the inspector's hover as a
    // pale wash.
    click(q('[data-node-id="node-1"]'));
    await until('the first canvas shows the picked node\'s card', () =>
      frontCanvas().querySelector(`[data-settings-form="node-1"][data-settings-draft="${draftId}"]`) !== null);

    click(tabs()[1]);
    await until('the tree follows the second canvas', () => rootEl.innerHTML.includes(shown('sandbox', otherId)));

    // the inspector's hover, in the second canvas: the tree wears a pale wash on that row…
    await connectFakePreview([]);
    agentPort.postMessage({ t: 'hover', nodeId: 'node-1' });
    await until('the hovered row is washed pale in the tree', () => q('[data-node-id="node-1"][data-hovered]') !== null);
    // …and the selection did not move for a pointer passing by
    expect(q('[data-node-id="node-1"][data-selected]'), 'hover is not a selection in the second draft').toBeNull();
    agentPort.postMessage({ t: 'hover', nodeId: null });
    await until('the wash leaves with the pointer', () => q('[data-node-id="node-1"][data-hovered]') === null);

    // a PICK in the second canvas is a selection — its card opens on ITS draft
    agentPort.postMessage({ t: 'pick', nodeId: 'node-1' });
    await until('the second canvas shows the card on its own draft', () =>
      frontCanvas().querySelector(`[data-settings-form="node-1"][data-settings-draft="${otherId}"]`) !== null);

    // ONE blue block per workspace: back in the first canvas, it sees the anchor living in the
    // second and SURRENDERS its own blue selection
    click(tabs()[0]);
    await until('the tree follows the first canvas back', () => rootEl.innerHTML.includes(shown('sandbox', draftId)));
    await until('its blue selection surrendered to the pick in the second', () => q('[data-node-id][data-selected]') === null);
  });

  it('@ui:workbench.shell.tabs-and-history a THIRD draft (another page) gets a third tab — the occupied ones are not touched', async () => {
    // the exact shape of the field report: two busy canvases, edit on a draft open nowhere —
    // it must NOT appear in either existing canvas
    expect(tabs().length, 'two busy canvases to start from').toBe(2);

    goPages();
    await expandRoute('meta');
    click(q('[data-page="meta"] [data-rev="1"] [data-action="duplicate"]'));
    await until('a THIRD tab appeared', () => tabs().length === 3);
    await until('the tree follows the fresh draft of the other page', () => rootEl.innerHTML.includes('meta · '));

    // the first canvas still holds its own sandbox draft — nothing was evicted
    click(tabs()[0]);
    await until('the first canvas still shows ITS draft', () => rootEl.innerHTML.includes(shown('sandbox', draftId)));

    // tidy: the extra tabs leave the story the way a user would take them out
    while (tabs().length > 1) {
      click(tabs()[tabs().length - 1].querySelector('[data-test-id="workbench-tab-close"]'));
      await new Promise((r) => setTimeout(r, 25));
    }
    await until('one tab remains', () => tabs().length === 1);
    // …and the address follows the closures
    await until('the address sheds the closed tabs', () =>
      openParam().includes(`sandbox__${draftId}`) && !openParam().includes('meta__') && !openParam().includes(otherId));
    // the closed tabs' sessions RETIRE from the hub: the tree lands on the canvas that is left
    await until('the tree follows the remaining canvas', () => rootEl.innerHTML.includes(shown('sandbox', draftId)));
  });

  it('@ui:workbench.pages.tree-revisions-and-publish publish: edited page went live', async () => {
    // publish the draft → it becomes version 2, live flips on disk, the list refetches itself
    goPages();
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
    // the dialog asks the publication's name: the draft's own words are offered, a name is typed
    const dialog = () => dom.window.document.querySelector('[data-test-id="publish-modal"]');
    await until('the publish dialog asked for a name', () => dialog() !== null);
    const nameInput = dialog().querySelector('[data-test-id="publish-modal-title"]');
    expect(nameInput.value, 'the draft\'s words are offered').toMatch(/^[a-z]+-[a-z]+$/);
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(nameInput, 'Autumn launch');
    nameInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    click(dialog().querySelector('[data-test-id="publish-modal-confirm"]'));
    await until('the pages panel froze', () => froze || panel.hasAttribute('data-frozen'));
    watch.disconnect();
    await until('version 2 published in the UI', () =>
      q('[data-page="sandbox"] [data-rev="2"]')?.getAttribute('data-status') === 'published');
    await until('and it thawed with the refetched listing', () => q('[data-test-id="pages-panel"][data-frozen]') === null);
    expect(dialog(), 'the dialog left with the publish').toBeNull();
    expect(q('[data-page="sandbox"] [data-rev="2"] [data-test-id="pages-revision-name"]')?.textContent, 'the revision goes by its name').toBe('Autumn launch');
    const meta = JSON.parse(fs.readFileSync(path.join(contentRoot, 'pages', 'sandbox', 'page.json'), 'utf8'));
    expect(meta, 'live flipped on disk, the name with it').toEqual({ scopeId: 'common', accessVersion: 1, live: 2, versions: { 1: 'archived', 2: 'published' }, names: { 2: 'Autumn launch' } });
    expect(fs.existsSync(draftFile), 'the draft became a version — its file is gone').toBe(false);
    // the canvas that held the draft now shows the revision it became — read-only, so no
    // autosave can bring the published draft back: the revision's row leads back to the editor,
    // where the tab that held the draft answers for the revision
    click(q('[data-page="sandbox"] [data-rev="2"] [data-action="open"]'));
    await until('the canvas reopened the draft as the published revision', () =>
      view() === 'editor' && rootEl.innerHTML.includes('published r2 — read-only'));
    // …and its settings LOOK read-only: a block picked there shows its form disabled, every control
    click(tabs()[0]);
    await until('the tree shows the revision', () => view() === 'editor' && q('[data-node-id="node-1"]') !== null);
    click(q('[data-node-id="node-1"]'));
    await until('the revision\'s form is mounted', () => q('[data-settings-form="node-1"] textarea[data-field="text"]') !== null);
    expect(q('[data-settings-form="node-1"]').closest('fieldset')?.disabled, 'the settings sit in a disabled fieldset').toBe(true);
    expect(q('[data-settings-form="node-1"] textarea[data-field="text"]').matches(':disabled'), 'the block\'s own field is disabled too').toBe(true);
    // …and the tree edits nothing either: rows select, but offer no move and no removal
    expect(q('[data-test-id="tree"][data-tree-readonly]'), 'the tree knows it shows a revision').not.toBeNull();
    expect(q('[data-test-id="tree-move-button"]'), 'no move button on any row').toBeNull();
    expect(q('[data-test-id="tree-remove-button"]'), 'no remove button on any row').toBeNull();
  });

  it('@ui:workbench.shell.tabs-and-history the address names the view and carries the open tabs — readable, and Back walks it', async () => {
    await until('the path names the front tab, the query its version', () =>
      dom.window.location.pathname === '/draft/pages/sandbox'
      && new dom.window.URLSearchParams(dom.window.location.search).get('rev') === '2');
    expect(openParam(), 'every open tab, in one parameter').toBe('sandbox__r.2');
    expect(dom.window.location.search.includes('%'), 'nothing percent-encodes — the address stays readable').toBe(false);
    goPages();
    await until('the list has its own address', () => dom.window.location.pathname === '/draft/pages');
    // a list is another page: its address carries no tabs — this browser tab remembers them
    expect(openParam(), 'the list\'s address is its own').toBe('');
    expect(dom.window.sessionStorage.getItem('mosetta-workbench-tabs'), 'the open tab is remembered for the way back').toBe('sandbox__r.2');
    dom.window.history.back();
    await until('Back returns to the editor', () => view() === 'editor' && dom.window.location.pathname === '/draft/pages/sandbox');
  });

  it('@ui:workbench.shell.quick-picker "+" opens the quick picker beside the editor: the compact pages, a pick, the backdrop and Escape close it', async () => {
    click(q('[data-test-id="workbench-tab-new"]'));
    await until('the picker opened with the compact list', () =>
      q('[data-test-id="workbench-picker"] [data-test-id="pages-panel"][data-layout="compact"]') !== null);
    await until('listing the routes', () => q('[data-test-id="workbench-picker"] [data-page="meta"]') !== null);
    // the prefabs are a switch away
    click(q('[data-test-id="workbench-picker-prefabs"]'));
    await until('the prefabs list took its place', () =>
      q('[data-test-id="workbench-picker"] [data-test-id="pages-panel"][data-kind="prefabs"]') !== null);
    click(q('[data-test-id="workbench-picker-pages"]'));
    await until('back to the pages', () => q('[data-test-id="workbench-picker"] [data-page="meta"]') !== null);
    click(q('[data-test-id="workbench-picker"] [data-page="meta"] [data-action="open-page"]'));
    await until('the page opened in a second tab', () => tabs().length === 2);
    await until('and the picker closed', () => q('[data-test-id="workbench-picker"]') === null);
    // a click on the desk (its backdrop — the preview is an iframe, which swallows clicks) closes it
    click(q('[data-test-id="workbench-tab-new"]'));
    await until('the picker opened again', () => q('[data-test-id="workbench-picker"]') !== null);
    q('[data-test-id="workbench-picker-backdrop"]').dispatchEvent(new dom.window.PointerEvent('pointerdown', { bubbles: true }));
    await until('the backdrop closed it', () => q('[data-test-id="workbench-picker"]') === null);
    click(q('[data-test-id="workbench-tab-new"]'));
    await until('the picker opened once more', () => q('[data-test-id="workbench-picker"]') !== null);
    dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await until('Escape closed it', () => q('[data-test-id="workbench-picker"]') === null);
    // tidy
    click(tabs()[1].querySelector('[data-test-id="workbench-tab-close"]'));
    await until('one tab remains', () => tabs().length === 1);
  });

  it('@ui:workbench.canvas.action-bar-and-preview-links the bar ends with the preview on its own: a new-tab link and a link to copy', async () => {
    const open = frontCanvas().querySelector('[data-test-id="canvas-open-preview"]');
    expect(open, 'the new-tab link').toBeTruthy();
    expect(open.getAttribute('href'), 'the preview opened through the host — no agent').toBe('/__mosetta__/preview/open?previewToken=sandbox.r2&path=%2Fsandbox');
    expect(open.getAttribute('target')).toBe('_blank');
    // the share button copies a link with the preview's key, made by the host — dev makes none:
    // the address that opens it for this site's editors, and the notice says which it is
    let copied = null;
    Object.defineProperty(dom.window.navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { copied = text; } } });
    click(frontCanvas().querySelector('[data-test-id="canvas-share-preview"]'));
    await until('the link reached the clipboard', () => copied === `${dom.window.location.origin}/__mosetta__/preview/open?previewToken=sandbox.r2&path=%2Fsandbox`);
    await until('and a notice said so', () => dom.window.document.body.textContent.includes('Preview link copied — it opens for this site\'s editors'));
  });

  it('@ui:workbench.editor.tree-resize the tree column resizes from its handle, and the width is this document\'s — kept in the address', async () => {
    const aside = () => q('[data-test-id="workbench-tree"]');
    const splitter = () => q('[data-test-id="workbench-splitter"]');
    const param = () => new dom.window.URLSearchParams(dom.window.location.search).get('tree');
    expect(aside().getAttribute('data-tree-width'), 'the default width to start from').toBe('280');
    expect(param(), 'the default width is not written').toBeNull();
    const pointer = (type, clientX) => splitter().dispatchEvent(new dom.window.PointerEvent(type, { bubbles: true, button: 0, clientX, pointerId: 1 }));
    pointer('pointerdown', 280);
    pointer('pointermove', 420);
    await until('the column follows the drag', () => aside().getAttribute('data-tree-width') === '420');
    pointer('pointerup', 420);
    await until('the width is committed to the address', () => param() === '420');
    expect(aside().style.width).toBe('420px');
    // another document keeps its own width: the second tab (meta's revision) is still at the default
    click(q('[data-test-id="workbench-tab-new"]'));
    await until('the picker opened', () => q('[data-test-id="workbench-picker"] [data-page="meta"]') !== null);
    click(q('[data-test-id="workbench-picker"] [data-page="meta"] [data-action="open-page"]'));
    await until('meta is in front', () => tabs().length === 2 && dom.window.location.pathname === '/draft/pages/meta');
    expect(aside().getAttribute('data-tree-width'), 'meta has its own, default width').toBe('280');
    expect(param(), 'and no width in its address').toBeNull();
    click(tabs()[0]);
    await until('back on sandbox, its width is back', () => aside().getAttribute('data-tree-width') === '420' && param() === '420');
    // the bounds hold: a drag past them is clamped
    pointer('pointerdown', 420);
    pointer('pointermove', 20);
    pointer('pointerup', 20);
    await until('the column never goes under its minimum', () => param() === '180');
    click(tabs()[1].querySelector('[data-test-id="workbench-tab-close"]'));
    await until('one tab remains', () => tabs().length === 1);
  });

  it('@ui:workbench.shell.sidebar-pin the sidebar folds to its icons for the editor, unfolds for the lists, and a pin keeps it open', async () => {
    const sidebar = () => q('[data-test-id="workbench-sidebar"]');
    expect(sidebar().hasAttribute('data-compact'), 'the editor in front: folded').toBe(true);
    goPages();
    await until('the list unfolds it', () => !sidebar().hasAttribute('data-compact'));
    // the list is another page: the editor comes back the way a browser comes back
    dom.window.history.back();
    await until('back in the editor it folds again', () => view() === 'editor' && sidebar().hasAttribute('data-compact'));
    // unfolded by hand, it stays so within the editor
    click(q('[data-test-id="workbench-sidebar-unfold"]'));
    await until('unfolded by hand', () => !sidebar().hasAttribute('data-compact'));
    click(q('[data-test-id="workbench-sidebar-fold"]'));
    await until('folded by hand', () => sidebar().hasAttribute('data-compact'));
    // pinned: it never folds on its own
    click(q('[data-test-id="workbench-sidebar-unfold"]'));
    await until('unfolded to reach the pin', () => q('[data-test-id="workbench-sidebar-pin"]') !== null);
    click(q('[data-test-id="workbench-sidebar-pin"]'));
    await until('pinned', () => sidebar().hasAttribute('data-pinned'));
    goPages();
    await until('the list', () => view() === 'list');
    dom.window.history.back();
    await until('the editor again', () => view() === 'editor' && tabs().length > 0);
    expect(sidebar().hasAttribute('data-compact'), 'pinned: the editor did not fold it').toBe(false);
    click(q('[data-test-id="workbench-sidebar-pin"]'));
    await until('unpinned', () => !sidebar().hasAttribute('data-pinned'));
  });

  it('@ui:workbench.shell.tabs-and-history closing the last tab is not a dead end: the list takes its place, the address forgets the tab', async () => {
    // a picker open over the editor leaves with it
    click(q('[data-test-id="workbench-tab-new"]'));
    await until('the picker is open', () => q('[data-test-id="workbench-picker"]') !== null);
    click(tabs()[0].querySelector('[data-test-id="workbench-tab-close"]'));
    await until('no tab is left', () => tabs().length === 0);
    expect(q('[data-test-id="workbench-picker"]'), 'the picker closed with the editor').toBeNull();
    await until('the list took the editor\'s place', () => view() === 'list' && dom.window.location.pathname === '/draft/pages');
    expect(openParam(), 'nothing open — the parameter left the address').toBe('');
    expect(dom.window.sessionStorage.getItem('mosetta-workbench-tabs'), 'nothing remembered either').toBeNull();
  });

  it('@ui:workbench.canvas.action-bar-and-preview-links the bar publishes a draft: the canvas reopens it as the revision it became, read-only', async () => {
    // the pre-fork draft is still on disk; it opens in a fresh tab with the bar's Publish on it
    goPages();
    await expandRoute('sandbox');
    await until('the other draft row is listed', () => q(`[data-page="sandbox"] [data-draft-id="${otherId}"] [data-action="open"]`) !== null);
    click(q(`[data-page="sandbox"] [data-draft-id="${otherId}"] [data-action="open"]`));
    await until('the draft is in front', () => view() === 'editor' && rootEl.innerHTML.includes(shown('sandbox', otherId)));
    const button = () => frontCanvas().querySelector('[data-test-id="canvas-publish-button"]');
    await until('the bar offers Publish, enabled once the draft is saved', () => button() !== null && !button().disabled);
    expect(frontCanvas().querySelector('[data-test-id="canvas-readonly-badge"]'), 'no read-only badge on a draft').toBeNull();
    // …a draft's badge instead: which draft, and that its edits are on disk
    expect(frontCanvas().querySelector('[data-test-id="canvas-draft-badge"]').textContent).toMatch(/^draft [a-z]+-[a-z]+ — saved$/);
    expect(button().querySelector('svg'), 'Publish wears its icon').toBeTruthy();
    click(button());
    const dialog = () => dom.window.document.querySelector('[data-test-id="publish-modal"]');
    await until('the bar asks the publication\'s name too', () => dialog() !== null);
    const offered = dialog().querySelector('[data-test-id="publish-modal-title"]').value;
    expect(offered, 'the draft\'s words are offered').toMatch(/^[a-z]+-[a-z]+$/);
    click(dialog().querySelector('[data-test-id="publish-modal-confirm"]'));
    await until('the canvas reopened the draft as the published revision', () => rootEl.innerHTML.includes('published r3 — read-only'));
    expect(dialog(), 'the dialog left with the publish').toBeNull();
    expect(button(), 'nothing to publish on a revision').toBeNull();
    await until('a notice said so', () => dom.window.document.body.textContent.includes('Published as r3'));
    const meta = JSON.parse(fs.readFileSync(path.join(contentRoot, 'pages', 'sandbox', 'page.json'), 'utf8'));
    expect(meta.live, 'live flipped on disk').toBe(3);
    expect(meta.names[3], 'named by the offered words').toBe(offered);
    expect(fs.existsSync(path.join(contentRoot, 'pages', 'sandbox', 'drafts', `${otherId}.json`)), 'the draft became the version').toBe(false);
    // the revision's way back to editing, right in the bar: a draft of it, opened in a tab beside
    const newDraft = () => frontCanvas().querySelector('[data-test-id="canvas-new-draft-button"]');
    expect(newDraft(), 'a revision offers a draft of itself').toBeTruthy();
    click(newDraft());
    await until('the draft opened beside the revision', () => tabs().length === 2
      && frontCanvas().querySelector('[data-test-id="canvas-draft-badge"]') !== null);
    while (tabs().length) {
      const before = tabs().length;
      click(tabs()[0].querySelector('[data-test-id="workbench-tab-close"]'));
      await until('a tab closed', () => tabs().length < before);
    }
  });

  it('@ui:workbench.shell.theme-toggle NovaContour theme defaults to dark, toggles to light and back, and persists without touching preview content', async () => {
    const shell = () => rootEl.querySelector('[data-test-id="workbench"]');
    const toggle = () => rootEl.querySelector('[data-test-id="workbench-theme-toggle"]');
    expect(shell()?.getAttribute('data-theme'), 'default theme is dark').toBe('dark');
    expect(toggle(), 'sidebar theme toggle button exists').toBeTruthy();
    expect(toggle()?.getAttribute('aria-pressed')).toBe('false');

    click(toggle());
    await until('theme switches to light', () => shell()?.getAttribute('data-theme') === 'light');
    expect(globalThis.document.documentElement.dataset.theme).toBe('light');
    expect(toggle()?.getAttribute('aria-pressed')).toBe('true');
    expect(dom.window.localStorage.getItem('mosetta.theme')).toBe('light');

    click(toggle());
    await until('theme switches back to dark', () => shell()?.getAttribute('data-theme') === 'dark');
    expect(globalThis.document.documentElement.dataset.theme).toBe('dark');
    expect(toggle()?.getAttribute('aria-pressed')).toBe('false');
    expect(dom.window.localStorage.getItem('mosetta.theme')).toBe('dark');
  });

  it('@ui:workbench.shell.navigation-loading shows instant progress and >250ms skeleton on slow cross-page move, uses zero-fetch shallow switches between list views, and clears cleanly on Back', async () => {
    // 1. Start on /draft/pages and verify list-to-list transitions use shallow routing (0 ?__mosetta_doc=1 fetches)
    goPages();
    await until('pages view active', () => view() === 'list' && dom.window.location.pathname === '/draft/pages');
    const beforeShallowDocs = docFetchCount;
    const t0 = Date.now();
    click(q('[data-test-id="workbench-nav-prefabs"]'));
    await until('prefabs view active', () => view() === 'list' && dom.window.location.pathname === '/draft/prefabs');
    click(q('[data-test-id="workbench-nav-distributions"]'));
    await until('palettes view active', () => view() === 'distributions' && dom.window.location.pathname === '/draft/palettes');
    click(q('[data-test-id="workbench-nav-secrets"]'));
    await until('secrets view active', () => view() === 'secrets' && dom.window.location.pathname === '/draft/secrets');
    click(q('[data-test-id="workbench-nav-pages"]'));
    await until('back on pages view', () => view() === 'list' && dom.window.location.pathname === '/draft/pages');
    const shallowDurationMs = Date.now() - t0;
    expect(docFetchCount - beforeShallowDocs, 'all 4 list-to-list switches avoid ?__mosetta_doc=1 fetches').toBe(0);
    expect(shallowDurationMs, '4 shallow switches stay well within latency budget').toBeLessThan(2000);

    // 2. Slow cross-page transition (Pages -> Home with 320ms document delay): instant bar + sidebar pending, skeleton after >250ms
    docFetchDelayMs = 320;
    try {
      const homeLink = q('[data-test-id="workbench-nav-home"]');
      click(homeLink);
      await until('progress bar and sidebar pending state appear immediately', () =>
        q('[data-test-id="workbench-progress-bar"]')?.getAttribute('data-active') === 'true'
        && q('[data-test-id="workbench-nav-home"]')?.getAttribute('data-pending') === 'true');
      expect(q('[data-test-id="workbench-nav-skeleton"]'), 'no skeleton flash before 250ms').toBeNull();
      await until('skeleton appears once transition exceeds 250ms', () => q('[data-test-id="workbench-nav-skeleton"]') !== null);
      await until('Home arrives and clears indicators', () =>
        view() === 'home'
        && q('[data-test-id="workbench-progress-bar"]')?.getAttribute('data-active') === 'false'
        && q('[data-test-id="workbench-nav-skeleton"]') === null);
    } finally {
      docFetchDelayMs = 0;
    }

    // 3. Browser Back returns to Pages with zero stuck progress indicator
    dom.window.history.back();
    await until('Back returns to pages without stuck progress bar', () =>
      view() === 'list'
      && dom.window.location.pathname === '/draft/pages'
      && q('[data-test-id="workbench-progress-bar"]')?.getAttribute('data-active') === 'false');
  });

  it('opens the live revision when a draft in the quick picker was published outside the workspace', async () => {
    goPages();
    await expandRoute('sandbox');
    click(q('[data-page="sandbox"] [data-rev="3"] [data-action="open"]'));
    await until('r3 shown', () => frontCanvas()?.querySelector('[data-test-id="canvas-readonly-badge"]')?.textContent === 'published r3 — read-only');

    const draftsDir = path.join(contentRoot, 'pages', 'sandbox', 'drafts');
    const freshFile = fs.readdirSync(draftsDir).find((file) => file.endsWith('.json')
      && JSON.parse(fs.readFileSync(path.join(draftsDir, file), 'utf8')).baseRev === 3);
    const staleId = freshFile.slice(0, -'.json'.length);
    click(q('[data-test-id="workbench-tab-new"]'));
    const route = () => q('[data-test-id="workbench-picker"] [data-page="sandbox"]');
    await until('the quick picker lists the page', () => route() !== null);
    if (!route().querySelector('[data-test-id="pages-expander"]')) click(route().querySelector('button[aria-expanded]'));
    const staleButton = () => route()?.querySelector(`[data-draft-id="${staleId}"] [data-action="open"]`);
    await until('the quick picker lists the draft', () => Boolean(staleButton()));

    // The local dev login is one-use. Act with its credential directly, bypassing the browser's
    // action manager so that this write cannot invalidate the open quick picker's cached list.
    const action = async (name, body) => {
      const url = new URL(`/api/server-action/@mosetta/editor@${EDITOR_VERSION}/content/server/${name}`, dom.window.location.origin);
      const response = await session.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      expect(response.status).toBe(200);
      return response.json();
    };
    const loaded = await action('loadPageDraft', { name: 'sandbox', draftId: staleId });
    const published = await action('publishPage', { name: 'sandbox', draftId: staleId, target: loaded.target });
    expect(published).toMatchObject({ ok: true, live: 4 });

    let releaseRead;
    holdDraftRead = new Promise((resolve) => { releaseRead = resolve; });
    try {
      click(staleButton());
      await until('the new tab reports loading', () => Boolean(frontCanvas()?.querySelector('[data-test-id="workbench-canvas-loading"]')));
      expect(frontCanvas().querySelector('iframe')).toBeNull();
      expect(frontCanvas().querySelector('[data-canvas-empty]')).toBeNull();
      expect(q('[data-test-id="workbench-tree"]').hasAttribute('data-tree-pending')).toBe(true);
      expect(tabLabels().at(-1)).toBe('sandbox · Draft');
    } finally {
      holdDraftRead = null;
      releaseRead();
    }
    await until('the new tab opens live r4', () => frontCanvas()?.querySelector('[data-test-id="canvas-readonly-badge"]')?.textContent === 'published r4 — read-only');
    expect(frontCanvas().querySelector('iframe').getAttribute('data-preview-src')).toContain('sandbox.r4');
    expect(dom.window.document.body.textContent).not.toContain('The page sandbox is gone');

    click(q('[data-test-id="workbench-tab-new"]'));
    await until('the quick picker is back', () => route() !== null);
    if (!route().querySelector('[data-test-id="pages-expander"]')) click(route().querySelector('button[aria-expanded]'));
    await until('the list reflects the latest publish', () => Boolean(route()?.querySelector('[data-rev="3"][data-status="archived"]')));
    expect(staleButton()).toBeFalsy();
    click(route().querySelector('[data-rev="3"][data-status="archived"] [data-action="open"]'));
    await until('r3 is marked archived in the Canvas', () => frontCanvas()?.querySelector('[data-test-id="canvas-readonly-badge"]')?.textContent === 'archived r3 — read-only');
  });

  it('@ui:workbench.shell.preview-realm-stub preview realm: the workbench inside a preview is a stub — no canvases, no iframes', async () => {
    // PREVIEW REALM (useIsPreviewMode via the shell flag): the WORKBENCH previews ITSELF — the
    // shell refuses to expand (an iframe in an iframe, forever, otherwise)
    dom.window.__mosettaPreview = true;
    const previewRootEl = globalThis.document.createElement('div');
    previewRootEl.id = 'preview-root';
    previewRootEl.setAttribute('data-modules-holder', HOLDER);
    globalThis.document.body.appendChild(previewRootEl);
    await mountRoot({ moduleLoader, loader, distro, rootEl: previewRootEl, page: {
      id: 'meta',
      reference: page.reference,
      pattern: '/meta',
      children: [{ id: 'meta-shell', reference: editorId('component', 'workbench'), children: [] }],
    } });
    await until('the shell stands as a stub inside the preview', () => previewRootEl.querySelector('[data-workbench-preview-stub]') !== null);
    expect(previewRootEl.querySelectorAll('iframe').length, 'no nested preview iframe').toBe(0);
    dom.window.__mosettaPreview = false;
  });
});
