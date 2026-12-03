// The RELOAD story: open drafts in two tabs, tear the workbench down and mount it afresh (a new
// DI world — exactly what F5 gives), and the same drafts come back into the same tabs: the path
// names the tab in front, `?open=` every open tab — the WHOLE workbench lives in the address, so
// the same URL on another machine is the same workspace.
// Then the field report's scenario on top of the restored state: editing a THIRD draft must open
// a THIRD canvas — the restored ones hold their own drafts and are neither vacant nor mirrors.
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
import { withLatestTools } from '../../../server/src/versionAlignment';
import { tileDescriptorsOf } from '../../../server/src/scriptEntries';
import { readThreeTierCatalogFromDir } from '../helpers/threeTierFixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', 'fixtures', 'editorapp');
const distro = path.join(root, 'dist', 'public');
const asServed = (page) => withLatestTools(page, tileDescriptorsOf(readThreeTierCatalogFromDir(distro)));
const require = createRequire(import.meta.url);
const HOLDER = '__mosettaModules__';

const DRAFTS = ['seeded-one', 'seeded-two', 'seeded-three'];

describe('workbench reload (open canvases survive it)', () => {
  let contentRoot = '';
  let dev = null;
  let dom = null;
  let rootEl = null;
  let loader = null;
  let moduleLoader = null;
  let page = null;
  let reactRoot = null;
  let originalFetch = null;
  let session = null;

  async function until(what, cond, timeoutMs = 15000) {
    const startedAt = Date.now();
    while (!cond()) {
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(`TIMEOUT: ${what}\n--- search: ${dom.window.location.search}\n--- innerHTML ---\n${rootEl.innerHTML}`);
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  const collect = (node, acc) => {
    if (node?.reference) acc.add(node.reference);
    for (const c of node.children || []) collect(c, acc);
    return acc;
  };
  const q = (sel) => rootEl.querySelector(sel);
  const click = (el) => el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  // drafts live behind the route row now — expanded again on every remount of the panel
  async function expandRoute(name) {
    await until(`route ${name} is listed`, () => q(`[data-test-id="pages-route"][data-page="${name}"]`) !== null);
    if (!q(`[data-page="${name}"] [data-test-id="pages-expander"]`)) {
      click(q(`[data-page="${name}"] button[aria-expanded]`));
    }
    await until(`route ${name} expanded`, () => q(`[data-page="${name}"] [data-test-id="pages-expander"]`) !== null);
  }
  const goPages = () => click(q('[data-test-id="workbench-nav-pages"]'));
  const tabs = () => [...rootEl.querySelectorAll('[data-test-id="workbench-tab"]')];
  const openParam = () => new dom.window.URLSearchParams(dom.window.location.search).get('open') ?? '';

  /** the workbench is three pages: the one the address names is the one a reload mounts */
  function pageFor(pathname) {
    const [, , kind, name] = pathname.split('/');
    const file = name ? 'draftEditor' : kind ? 'draftList' : 'draft';
    return asServed(JSON.parse(fs.readFileSync(path.join(distro, 'pages', `${file}.json`), 'utf8')));
  }

  async function mountWorkbench() {
    rootEl = globalThis.document.createElement('div');
    rootEl.setAttribute('data-modules-holder', HOLDER);
    globalThis.document.body.appendChild(rootEl);
    const mounted = pageFor(dom.window.location.pathname);
    const wanted = collect(mounted, new Set());
    if (mounted.fallback) wanted.add(mounted.fallback);
    await Promise.all([...wanted].map((ref) => loader.load(ref)));
    reactRoot = await mountRoot({ moduleLoader, loader, distro, rootEl, page: mounted });
  }

  beforeAll(async () => {
    const PORT = await freePort();
    const WORKER_ORIGIN = `http://127.0.0.1:${PORT}`;

    // isolated content: one published page + THREE seeded drafts of it on disk
    contentRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-reload-'));
    fs.cpSync(path.join(root, 'pages'), path.join(contentRoot, 'pages'), { recursive: true });
    fs.mkdirSync(path.join(contentRoot, 'pages', 'sandbox', 'versions'), { recursive: true });
    fs.mkdirSync(path.join(contentRoot, 'pages', 'sandbox', 'drafts'), { recursive: true });
    const doc = {
      id: 'sandbox',
      reference: '@fixture/editorapp@0.0.1/main/component',
      pattern: '/sandbox',
      fallback: '@fixture/editorapp@0.0.1/fallback/component',
      children: [],
    };
    fs.writeFileSync(path.join(contentRoot, 'pages', 'sandbox', 'page.json'), JSON.stringify({ scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published' } }));
    fs.writeFileSync(path.join(contentRoot, 'pages', 'sandbox', 'versions', '1.json'), JSON.stringify(doc));
    for (const id of DRAFTS) {
      fs.writeFileSync(
        path.join(contentRoot, 'pages', 'sandbox', 'drafts', `${id}.json`),
        JSON.stringify({ ...doc, seq: 1, createdAt: '2026-08-10T00:00:00.000Z', baseRev: 1 }),
      );
    }

    dev = await startDev({ ...nodeBinding, root, port: PORT, contentRoot, write: true, typecheck: false });

    originalFetch = globalThis.fetch;
    session = await devEditorSession(dev, originalFetch.bind(globalThis));
    globalThis.fetch = session.fetch;

    page = asServed(JSON.parse(fs.readFileSync(path.join(distro, 'pages', 'draft.json'), 'utf8')));
    dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: `${WORKER_ORIGIN}/draft`,
      pretendToBeVisual: true,
    });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    if (!globalThis.MessageChannel) globalThis.MessageChannel = MessageChannel;
    class ResizeObserverShim { observe() {} unobserve() {} disconnect() {} }
    globalThis.ResizeObserver = ResizeObserverShim;
    dom.window.ResizeObserver = ResizeObserverShim;
    // a browser always has requestAnimationFrame; the node realm lacks it
    if (!globalThis.requestAnimationFrame) {
      globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 16);
      globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
    }

    moduleLoader = createFileModuleLoader({ base: pathToFileURL(distro).href.replace(/\/?$/, '/'), config: page.settings && page.settings.versions });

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

    await mountWorkbench();
  }, COLD_BUILD_TIMEOUT);

  afterAll(async () => {
    if (globalThis.fetch === session?.fetch) globalThis.fetch = originalFetch;
    await dev?.shutdown();
    try { fs.rmSync(contentRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('two drafts open into two tabs, and the address knows both', async () => {
    await until('the shell mounted', () => q('[data-test-id="workbench"]') !== null);
    goPages();
    await expandRoute('sandbox');
    await until('pages panel is up', () => q(`[data-page="sandbox"] [data-draft-id="${DRAFTS[0]}"] [data-action="open"]`) !== null);
    click(q(`[data-page="sandbox"] [data-draft-id="${DRAFTS[0]}"] [data-action="open"]`));
    await until('first draft on screen', () => rootEl.innerHTML.includes(`sandbox · ${DRAFTS[0].slice(0, 8)}`));

    goPages();
    await expandRoute('sandbox');
    await until('pages back', () => q(`[data-page="sandbox"] [data-draft-id="${DRAFTS[1]}"] [data-action="open"]`) !== null);
    click(q(`[data-page="sandbox"] [data-draft-id="${DRAFTS[1]}"] [data-action="open"]`));
    await until('second draft got its own tab', () => tabs().length === 2);
    await until('the address carries both', () =>
      openParam().includes(`sandbox__${DRAFTS[0]}`) && openParam().includes(`sandbox__${DRAFTS[1]}`));
    expect(dom.window.location.pathname, 'the path names the tab in front').toBe('/draft/pages/sandbox');
    expect(new dom.window.URLSearchParams(dom.window.location.search).get('draft')).toBe(DRAFTS[1]);
  });

  it('a RELOAD (fresh mount, same window) brings both tabs back with their drafts, the same one in front', async () => {
    reactRoot.unmount();
    rootEl.remove();
    await mountWorkbench();

    await until('both tabs restored from the address', () => tabs().length === 2);
    await until('the tab in front got its draft back — the one the path named', () =>
      rootEl.innerHTML.includes(`sandbox · ${DRAFTS[1].slice(0, 8)}`));
    expect(tabs()[1].hasAttribute('aria-selected') && tabs()[1].getAttribute('aria-selected') === 'true',
      'the second tab is the one in front').toBe(true);
    await until('and the address SURVIVED the reload', () =>
      openParam().includes(`sandbox__${DRAFTS[0]}`) && openParam().includes(`sandbox__${DRAFTS[1]}`));
  });

  it('the field report, on the restored state: a third draft opens a THIRD tab', async () => {
    goPages();
    await expandRoute('sandbox');
    await until('pages panel is back', () => q(`[data-page="sandbox"] [data-draft-id="${DRAFTS[2]}"] [data-action="open"]`) !== null);
    click(q(`[data-page="sandbox"] [data-draft-id="${DRAFTS[2]}"] [data-action="open"]`));

    await until('a THIRD tab appeared — the restored two were not treated as vacant', () => tabs().length === 3);
    await until('the tree follows the third draft', () => rootEl.innerHTML.includes(`sandbox · ${DRAFTS[2].slice(0, 8)}`));
    // the first canvas still holds ITS draft — no mirror, no eviction
    click(tabs()[0]);
    await until('the first canvas kept its own draft', () => rootEl.innerHTML.includes(`sandbox · ${DRAFTS[0].slice(0, 8)}`));
    await until('the address carries all three', () => DRAFTS.every((id) => openParam().includes(`sandbox__${id}`)));
  });
});
