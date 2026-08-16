// The RELOAD story: open drafts in two canvases, tear the workbench down and mount it afresh
// (a new DI world — exactly what F5 gives), and the same drafts come back into the same canvas
// tabs: the ?workbench= arrangement parameter restores the TABS (ordinals included), the
// ?canvas= address restores their CONTENT — the WHOLE workbench now lives in the address, so
// the same URL on another machine is the same workspace.
// Then the field report's scenario on top of the restored state: editing a THIRD draft must open
// a THIRD canvas — the restored ones hold their own drafts and are neither vacant nor mirrors.
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDev } from '../../../cli/src/dev.mjs';
import { installResolver } from '@distrojs/runtime/resolver';
import { createModuleLoader } from '@distrojs/runtime/module-loader';
import { freePort } from '../harness/freePort.mjs';
import { mountRoot } from '../harness/mountRoot.mjs';
import { nodeBinding } from '../harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..', '..', '..', 'apps', 'online-store');
const distro = path.join(root, 'dist', 'public');
const require = createRequire(import.meta.url);
const HOLDER = '__distrojsModules__';

const DRAFTS = ['seeded-one', 'seeded-two', 'seeded-three'];

describe('workbench reload (open canvases survive it)', () => {
  let contentRoot = '';
  let dev = null;
  let dom = null;
  let rootEl = null;
  let loader = null;
  let page = null;
  let reactRoot = null;

  async function until(what, cond, timeoutMs = 15000) {
    const startedAt = Date.now();
    while (!cond()) {
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(`TIMEOUT: ${what}\n--- search: ${dom.window.location.search}\n--- innerHTML ---\n${rootEl.innerHTML}`);
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  const q = (sel) => rootEl.querySelector(sel);
  const click = (el) => el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  // drafts live behind the route row now — expanded again on every remount of the panel
  async function expandRoute(name) {
    await until(`route ${name} is listed`, () => q(`[data-page="${name}"]`) !== null);
    if (!q(`[data-page="${name}"] [data-test-id="pages-expander"]`)) {
      click(q(`[data-page="${name}"] button[aria-expanded]`));
    }
    await until(`route ${name} expanded`, () => q(`[data-page="${name}"] [data-test-id="pages-expander"]`) !== null);
  }
  const focusPanel = (slot) => dom.window.dispatchEvent(new dom.window.CustomEvent('distrojs-ui:dock-focus', { detail: { slot } }));
  const canvasTabs = () => [...rootEl.querySelectorAll('.dv-tab')].filter((t) => t.textContent.startsWith('Canvas'));
  const search = () => dom.window.location.search;

  async function mountWorkbench() {
    rootEl = globalThis.document.createElement('div');
    rootEl.setAttribute('data-modules-holder', HOLDER);
    globalThis.document.body.appendChild(rootEl);
    reactRoot = await mountRoot({ loader, distro, rootEl, page });
  }

  beforeAll(async () => {
    const PORT = await freePort();
    const WORKER_ORIGIN = `http://127.0.0.1:${PORT}`;

    // isolated content: one published page + THREE seeded drafts of it on disk
    contentRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'distrojs-reload-'));
    fs.mkdirSync(path.join(contentRoot, 'pages', 'sandbox', 'versions'), { recursive: true });
    fs.mkdirSync(path.join(contentRoot, 'pages', 'sandbox', 'drafts'), { recursive: true });
    const doc = {
      id: 'sandbox',
      reference: '_ns_online-store_t_component_n_main_v_0_0_1',
      pattern: '/sandbox',
      fallback: '_ns_online-store_t_component_n_fallback_v_0_0_1',
      children: [],
    };
    fs.writeFileSync(path.join(contentRoot, 'pages', 'sandbox', 'page.json'), JSON.stringify({ live: 1, versions: { 1: 'published' } }));
    fs.writeFileSync(path.join(contentRoot, 'pages', 'sandbox', 'versions', '1.json'), JSON.stringify(doc));
    for (const id of DRAFTS) {
      fs.writeFileSync(
        path.join(contentRoot, 'pages', 'sandbox', 'drafts', `${id}.json`),
        JSON.stringify({ ...doc, seq: 1, createdAt: '2026-08-10T00:00:00.000Z', baseRev: 1 }),
      );
    }

    dev = await startDev({ ...nodeBinding, root, port: PORT, contentRoot, write: true, typecheck: false });

    const nodeFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = (input, init) =>
      nodeFetch(typeof input === 'string' && input.startsWith('/') ? `${WORKER_ORIGIN}${input}` : input, init);

    page = JSON.parse(fs.readFileSync(path.join(distro, 'pages', 'draft.json'), 'utf8'));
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
    // dockview's fromJSON debounces positions through the BARE requestAnimationFrame, which the
    // node realm lacks (a browser always has it) — the restore path needs the shim
    if (!globalThis.requestAnimationFrame) {
      globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 16);
      globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
    }

    require('systemjs/dist/system-node.cjs');
    require('systemjs/dist/extras/named-register.js');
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

    await mountWorkbench();
  }, 120_000);

  afterAll(async () => {
    await dev?.shutdown();
    try { fs.rmSync(contentRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('two drafts open into two canvases, and the address knows both', async () => {
    await expandRoute('sandbox');
    await until('pages panel is up', () => q(`[data-page="sandbox"] [data-draft-id="${DRAFTS[0]}"] [data-action="edit"]`) !== null);
    click(q(`[data-page="sandbox"] [data-draft-id="${DRAFTS[0]}"] [data-action="edit"]`));
    await until('first draft on screen', () => rootEl.innerHTML.includes(`sandbox · ${DRAFTS[0].slice(0, 8)}`));

    focusPanel('pages');
    await expandRoute('sandbox');
    await until('pages back', () => q(`[data-page="sandbox"] [data-draft-id="${DRAFTS[1]}"] [data-action="edit"]`) !== null);
    click(q(`[data-page="sandbox"] [data-draft-id="${DRAFTS[1]}"] [data-action="edit"]`));
    await until('second draft got its own canvas', () => canvasTabs().length === 2);
    await until('the address carries both', () =>
      search().includes(`__sandbox__${DRAFTS[0]}`) && search().includes(`__sandbox__${DRAFTS[1]}`));
    // the arrangement write is debounced behind the layout burst — the reload story needs the
    // address CONSISTENT before tearing down (a real F5 reads whatever had landed, same deal)
    await until('and the arrangement parameter caught up', () => search().includes('workbench='));
  });

  it('a RELOAD (fresh mount, same window) brings both canvases back with their drafts', async () => {
    reactRoot.unmount();
    rootEl.remove();
    await mountWorkbench();

    await until('both canvas tabs restored from the arrangement parameter', () => canvasTabs().length === 2);
    await until('the active canvas got its draft back', () => rootEl.innerHTML.includes(`sandbox · ${DRAFTS[0].slice(0, 8)}`)
      || rootEl.innerHTML.includes(`sandbox · ${DRAFTS[1].slice(0, 8)}`));
    await until('and the address SURVIVED the reload', () =>
      search().includes(`__sandbox__${DRAFTS[0]}`) && search().includes(`__sandbox__${DRAFTS[1]}`));
  });

  it('the field report, on the restored state: a third draft opens a THIRD canvas', async () => {
    focusPanel('pages');
    await expandRoute('sandbox');
    await until('pages panel is back', () => q(`[data-page="sandbox"] [data-draft-id="${DRAFTS[2]}"] [data-action="edit"]`) !== null);
    click(q(`[data-page="sandbox"] [data-draft-id="${DRAFTS[2]}"] [data-action="edit"]`));

    await until('a THIRD canvas appeared — the restored two were not treated as vacant', () => canvasTabs().length === 3);
    await until('the tree follows the third draft', () => rootEl.innerHTML.includes(`sandbox · ${DRAFTS[2].slice(0, 8)}`));
    // the first canvas still holds ITS draft — no mirror, no eviction
    focusPanel('canvas');
    await until('the first canvas kept its own draft', () => rootEl.innerHTML.includes(`sandbox · ${DRAFTS[0].slice(0, 8)}`));
    await until('the address carries all three', () => DRAFTS.every((id) => search().includes(`__sandbox__${id}`)));
  });
});
