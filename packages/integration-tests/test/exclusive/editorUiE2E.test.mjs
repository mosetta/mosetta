// The FULL editor loop in a browser-like environment: jsdom runs the real dev-workbench page
// (the workbench shell with its pages list, built from real sources), useServerAction talks
// through workerd (Worker Loader isolate → content module → provider) and a click on "publish"
// flips a real revision on disk — with the pages list refetching itself via tag invalidation.
import { COLD_BUILD_TIMEOUT } from '../harness/coldBuild.mjs';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDev } from '../../../cli/src/dev.mjs';
import { createTileLoader } from '@mosetta/runtime/tile-loader';
import { formatTileId, parseBlueprintRef } from '@mosetta/runtime/naming';
import { artifactKeyOf } from '../../../build/src/moduleName.mjs';
import { createFileModuleLoader } from '../harness/fileLoader.mjs';
import { freePort } from '../harness/freePort.mjs';
import { mountRoot } from '../harness/mountRoot.mjs';
import { nodeBinding } from '../harness/buildBinding.mjs';
import { devEditorSession } from '../harness/devEditorSession.mjs';
import { editorId } from '../harness/editorVersion.mjs';
import { withLatestTools } from '../../../server/src/versionAlignment';
import { tileDescriptorsOf } from '../../../server/src/scriptEntries';
import { readThreeTierCatalogFromDir } from '../helpers/threeTierFixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', 'fixtures', 'editorapp');
const distro = path.join(root, 'dist', 'public');

/** the page as the server hands it over: its tools (the editor's root and shell) at their latest */
const asServed = (page) => withLatestTools(page, tileDescriptorsOf(readThreeTierCatalogFromDir(distro)));
const require = createRequire(import.meta.url);

describe('editor UI e2e (browser → useServerAction → workerd → provider → disk)', () => {
  let contentRoot = '';
  let dev = null;
  let dom = null;
  let rootEl = null;
  let originalFetch = null;
  let session = null;
  let releaseComponents = () => {};
  let componentsRequested = false;

  async function until(what, cond, timeoutMs = 15000) {
    const startedAt = Date.now();
    while (!cond()) {
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(`TIMEOUT: ${what}\n--- innerHTML ---\n${rootEl.innerHTML}`);
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  function status(rev) {
    return rootEl.querySelector(`[data-page="seed"] [data-rev="${rev}"]`)?.getAttribute('data-status');
  }

  // routes list collapsed — revisions and drafts render behind a click on the route row
  async function expandRoute(name) {
    await until(`route ${name} is listed`, () => rootEl.querySelector(`[data-test-id="pages-route"][data-page="${name}"]`) !== null);
    if (!rootEl.querySelector(`[data-page="${name}"] [data-test-id="pages-expander"]`)) {
      rootEl.querySelector(`[data-page="${name}"] button[aria-expanded]`)
        .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    }
    await until(`route ${name} expanded`, () =>
      rootEl.querySelector(`[data-page="${name}"] [data-test-id="pages-expander"]`) !== null);
  }

  beforeAll(async () => {
    const PORT = await freePort();
    const WORKER_ORIGIN = `http://127.0.0.1:${PORT}`;

    // seed content: one page entity with a published version 1 and one DRAFT → the UI will publish the draft
    contentRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-editor-ui-'));
    fs.cpSync(path.join(root, 'pages'), path.join(contentRoot, 'pages'), { recursive: true });
    const seedDoc = (marker) => ({
      id: 'seed',
      reference: '@fixture/editorapp@0.0.1/main/component',
      pattern: '/seed',
      fallback: '@fixture/editorapp@0.0.1/fallback/component',
      children: [{ id: marker, reference: editorId('component', 'treeView'), children: [] }],
    });
    fs.mkdirSync(path.join(contentRoot, 'pages', 'seed', 'versions'), { recursive: true });
    fs.mkdirSync(path.join(contentRoot, 'pages', 'seed', 'drafts'), { recursive: true });
    fs.writeFileSync(
      path.join(contentRoot, 'pages', 'seed', 'page.json'),
      JSON.stringify({ scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published' } }),
    );
    fs.writeFileSync(path.join(contentRoot, 'pages', 'seed', 'versions', '1.json'), JSON.stringify(seedDoc('v1')));
    fs.writeFileSync(
      path.join(contentRoot, 'pages', 'seed', 'drafts', 'seed-work1.json'),
      JSON.stringify({ ...seedDoc('v2'), seq: 1, createdAt: '2026-08-10T00:00:00.000Z', baseRev: 1 }),
    );

    // ONE port: dev brings up workerd with static, render AND the content channel —
    // the editor needs exactly the channel, so the test drives the real dev, not a harness provider
    dev = await startDev({ ...nodeBinding, root, port: PORT, contentRoot, write: true, typecheck: false });

    // origin-absolute /api/... fetches from the hook must reach workerd (jsdom has no own network)
    originalFetch = globalThis.fetch;
    session = await devEditorSession(dev, originalFetch.bind(globalThis));
    const componentsReady = new Promise((resolve) => { releaseComponents = resolve; });
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, session.origin);
      if (url.pathname.endsWith('/listComponents')) {
        componentsRequested = true;
        await componentsReady;
      }
      return session.fetch(input, init);
    };

    // the dev workbench page (devOnly) — main.app root with the workbench shell
    // mounted here, past the server: led the way the server leads it (versionAlignment.ts)
    const page = asServed(JSON.parse(fs.readFileSync(path.join(distro, 'pages', 'draft.json'), 'utf8')));

    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: `${WORKER_ORIGIN}/draft`,
      pretendToBeVisual: true,
    });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    if (!globalThis.MessageChannel) globalThis.MessageChannel = MessageChannel;
    // the canvas watches its stage — jsdom lacks ResizeObserver
    class ResizeObserverShim { observe() {} unobserve() {} disconnect() {} }
    globalThis.ResizeObserver = ResizeObserverShim;
    dom.window.ResizeObserver = ResizeObserverShim;

    const moduleLoader = createFileModuleLoader({ base: pathToFileURL(distro).href.replace(/\/?$/, '/'), config: page.settings && page.settings.versions });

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
    const loader = createTileLoader(moduleLoader, (ref) => pathToFileURL(path.join(distro, artifactKeyOf(fullRef(ref)))).href);
    await Promise.all([...refs].map((ref) => loader.load(ref)));

    const HOLDER = '__mosettaModules__';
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
    releaseComponents();
    if (originalFetch) globalThis.fetch = originalFetch;
    // SIGKILL: workerd occasionally survives SIGTERM and its stdio pipes then keep node alive forever
    await dev?.shutdown();
    try { fs.rmSync(contentRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('@ui:workbench.pages.create-and-delete @ui:workbench.canvas.unified-select creating a page: the dialog names it as the path is typed; the root is chosen in the editor, from the real catalog', async () => {
    const click = (el) => el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await until('the shell mounted', () => rootEl.querySelector('[data-test-id="workbench"]') !== null);
    click(rootEl.querySelector('[data-test-id="workbench-nav-pages"]'));
    await until('the pages view is up', () => rootEl.querySelector('[data-test-id="workbench-main"] [data-test-id="pages-panel-create"]') !== null);
    click(rootEl.querySelector('[data-test-id="workbench-main"] [data-test-id="pages-panel-create"]'));
    await until('the create dialog opened', () => rootEl.querySelector('[data-test-id="pages-create-input"]') !== null);
    const input = rootEl.querySelector('[data-test-id="pages-create-input"]');
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input, '/fresh/one');
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await until('the name is said as the path is typed', () =>
      rootEl.querySelector('[data-test-id="pages-create-name"]')?.getAttribute('data-name') === 'freshOne');
    expect(rootEl.querySelector('[data-test-id="pages-create-root"]'), 'no root to pick in the dialog').toBeNull();
    await until('the component catalogue is requested', () => componentsRequested);
    expect(rootEl.querySelector('[data-test-id="pages-create-submit"]').disabled, 'creation waits for the real root catalogue').toBe(true);
    releaseComponents();
    await until('the component catalogue enables creation', () => !rootEl.querySelector('[data-test-id="pages-create-submit"]').disabled);
    click(rootEl.querySelector('[data-test-id="pages-create-submit"]'));
    await until('the editor opened on the new draft', () =>
      rootEl.querySelector('[data-test-id="workbench"]').getAttribute('data-view') === 'editor'
      && rootEl.querySelector('[data-edited-page="freshOne"]') !== null);
    // the root component is the page's setting now: the real roots, through workerd, with the
    // app's own root chosen by default (the canvas module mounts in its own time — its bar first)
    const pageSettings = () => rootEl.querySelector('[data-test-id="workbench-canvas"][data-front] [data-test-id="canvas-page-settings"]');
    await until('the canvas bar is up', () => pageSettings() !== null);
    click(pageSettings());
    await until('the page settings root select is mounted', () =>
      rootEl.querySelector('[data-test-id="settings-root-select"]') !== null);
    const select = rootEl.querySelector('[data-test-id="settings-root-select"]');
    expect(select.getAttribute('data-value'), 'the app\'s own root is the default').toBe('@fixture/editorapp@0.0.1/main/component');
    click(select);
    await until('the page settings list the catalog\'s roots', () =>
      globalThis.document.querySelector(`[data-select-menu] [role="option"][data-value="${editorId('component', 'page')}"]`) !== null);
    const roots = [...globalThis.document.querySelectorAll('[data-select-menu] [role="option"]')].map((el) => el.getAttribute('data-value'));
    expect(roots.includes('@fixture/editorapp@0.0.1/main/component'), 'the app\'s own root, stamped by the build').toBe(true);
    expect(roots.includes(editorId('component', 'page')), 'and the editor\'s generic page root').toBe(true);
    // and it can be swapped — the children stay, the step is undoable
    click(globalThis.document.querySelector(`[data-select-menu] [role="option"][data-value="${editorId('component', 'page')}"]`));
    await until('the draft\'s root changed', () => rootEl.querySelector('[data-test-id="settings-root-select"]')?.getAttribute('data-value') === editorId('component', 'page'));
    click(rootEl.querySelector('[data-test-id="workbench-nav-pages"]'));
    await until('back on the list', () => rootEl.querySelector('[data-test-id="workbench"]').getAttribute('data-view') === 'list');
  });

  it('@ui:workbench.pages.tree-revisions-and-publish pagesPanel: two-axis entity rendered from the provider', async () => {
    await until('pagesPanel shows the seed route', () => rootEl.querySelector('[data-page="seed"]') !== null);
    expect(rootEl.querySelector('[data-page="seed"]').getAttribute('data-pattern'), 'the row wears the ROUTE, not the key')
      .toBe('/seed');
    // folded, the row names its versions as tags: the live revision, the drafts, and "…" (jsdom
    // lays nothing out, so no draft "fits" — every tag is still rendered, the unfit ones hidden)
    const folded = rootEl.querySelector('[data-page="seed"] [data-test-id="pages-route-tags"]');
    expect(folded?.querySelector('[data-tag-kind="live"]')?.textContent, 'the live tag').toBe('r1');
    expect(folded?.querySelector('[data-tag-kind="draft"][data-draft-id="seed-work1"]'), 'a tag per draft').toBeTruthy();
    const more = folded?.querySelector('[data-tag-kind="more"]');
    expect(more, 'a "…" tag while drafts are left out').toBeTruthy();
    // hidden actions explain themselves: the platform tooltip shows at once, no native titles
    const chevron = rootEl.querySelector('[data-page="seed"] [data-action="toggle"]');
    chevron.dispatchEvent(new dom.window.Event('pointerover', { bubbles: true }));
    await until('the chevron explains itself', () =>
      dom.window.document.querySelector('[data-test-id="workbench-tooltip"]')?.textContent.startsWith('Show every version'));
    expect(rootEl.querySelector('[data-test-id="pages-panel"] [title]'), 'no native title in the panel').toBeNull();
    // "…" unfolds the versions — the same list the chevron shows
    more.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await until('"…" unfolded the versions', () =>
      rootEl.querySelector('[data-page="seed"] [data-test-id="pages-expander"]') !== null);
    expect(rootEl.querySelector('[data-page="seed"] [data-action="toggle"]').getAttribute('aria-expanded')).toBe('true');
    await expandRoute('seed');
    expect(status('1'), 'version 1 shown as published').toBe('published');
    expect(rootEl.querySelector('[data-page="seed"] [data-draft-id="seed-work1"]'), 'the draft row shows from the listing').toBeTruthy();
  });

  it('@ui:workbench.pages.tree-revisions-and-publish publish click: isolate mutation → disk flip → self-refetching list (tag invalidation)', async () => {
    // click publish → mutation through the isolate → provider copies the draft into version 2,
    // flips the meta on disk → 'pages' tag invalidated → the visible list refetches ITSELF
    await expandRoute('seed');
    const btn = rootEl.querySelector('[data-page="seed"] [data-draft-id="seed-work1"] [data-action="publish"]');
    expect(btn, 'publish button present on the draft row').toBeTruthy();
    btn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    // the dialog asks the publication's name; a seeded draft has no words of its own — its id's start is offered
    await until('the publish dialog opened', () => dom.window.document.querySelector('[data-test-id="publish-modal"]') !== null);
    const nameInput = dom.window.document.querySelector('[data-test-id="publish-modal-title"]');
    expect(nameInput.value).toBe('seed-wor');
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(nameInput, 'First words');
    nameInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    dom.window.document.querySelector('[data-test-id="publish-modal-confirm"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));

    await until('list refetched with version 2 live', () => status('2') === 'published' && status('1') === 'archived');
    const metaOnDisk = JSON.parse(fs.readFileSync(path.join(contentRoot, 'pages', 'seed', 'page.json'), 'utf8'));
    expect(metaOnDisk, 'revision flipped on disk, named').toEqual({ scopeId: 'common', accessVersion: 1, live: 2, versions: { 1: 'archived', 2: 'published' }, names: { 2: 'First words' } });
    const published = JSON.parse(fs.readFileSync(path.join(contentRoot, 'pages', 'seed', 'versions', '2.json'), 'utf8'));
    expect('seq' in published || 'createdAt' in published, 'the published version is pure content').toBe(false);
    expect(fs.existsSync(path.join(contentRoot, 'pages', 'seed', 'drafts', 'seed-work1.json')), 'the draft became the version').toBe(false);
  });

  it('@ui:workbench.pages.create-and-delete delete page: the whole-page trash asks in a dialog that shows what goes, then every entity file goes', async () => {
    await expandRoute('seed');
    const trash = () => rootEl.querySelector('[data-page="seed"] [data-action="delete-page"]');
    const modal = () => dom.window.document.querySelector('[data-test-id="pages-delete-modal"]');
    const clickEl = (el) => el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    expect(trash(), 'the whole-page trash closes the expander').toBeTruthy();

    // the trash opens the dialog — nothing leaves the disk
    clickEl(trash());
    await until('the delete dialog opened', () => modal() !== null);
    const summary = modal().querySelector('[data-test-id="pages-delete-summary"]');
    expect(summary.textContent, 'it names the route that goes').toContain('/');
    expect(summary.querySelector('[data-rev="2"]'), 'and every revision').not.toBeNull();
    expect(summary.querySelector('[data-rev="1"]')).not.toBeNull();
    expect(fs.existsSync(path.join(contentRoot, 'pages', 'seed')), 'opening the dialog deletes nothing').toBe(true);

    // cancel closes it and keeps the page
    clickEl(modal().querySelector('[data-test-id="pages-delete-cancel"]'));
    await until('the dialog closed', () => modal() === null);
    expect(fs.existsSync(path.join(contentRoot, 'pages', 'seed')), 'cancel deletes nothing').toBe(true);

    // confirm: known content files are deleted, the list refetches and the route is gone
    clickEl(trash());
    await until('the delete dialog opened again', () => modal() !== null);
    clickEl(modal().querySelector('[data-test-id="pages-delete-confirm"]'));
    await until('the seed route left the list', () => rootEl.querySelector('[data-page="seed"]') === null);
    expect(modal(), 'the dialog left with it').toBeNull();
    const left = fs.existsSync(path.join(contentRoot, 'pages', 'seed'))
      ? fs.readdirSync(path.join(contentRoot, 'pages', 'seed'), { recursive: true, withFileTypes: true }).filter((entry) => !entry.isDirectory()) : [];
    expect(left, 'all entity files and history are gone; empty local directories may remain').toEqual([]);
  });
});
