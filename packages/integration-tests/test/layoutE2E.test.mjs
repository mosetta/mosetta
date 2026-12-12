// The dock module of mosetta-ui — a
// unity-like dock — builds and
// renders end-to-end:
//   build:  dock module + the dockview-react → dockview → dockview-core dependency chain become
//           System artifacts; dockview's css ships as a SHARED unscoped entity (body{} neutralized);
//   render: /bench page → three panels from settings, tree children fill panels BY SLOT, tabs
//           carry titles, and the user's arrangement rides the address bar as a compact query
//           parameter (a preference, never content).
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { JSDOM } from 'jsdom';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { staticBuild } from '../../cli/src/staticBuild.mjs';
import { createTileLoader } from '@mosetta/runtime/tile-loader';
import { formatTileId, parseBlueprintRef } from '@mosetta/runtime/naming';
import { tileScopeClass } from '@mosetta/react/internal';
import { artifactKeyOf } from '../../build/src/moduleName.mjs';
import { createFileModuleLoader } from './harness/fileLoader.mjs';
import { mountRoot } from './harness/mountRoot.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { KIT_VERSION } from './harness/editorVersion.mjs';
import { readThreeTierCatalogFromDir } from './helpers/threeTierFixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');
const require = createRequire(import.meta.url);

const DOCK = `@mosetta/ui-kit-react@${KIT_VERSION}/dock/component`;

describe('@mosetta/ui-kit-react dock e2e', () => {
  let distro = '';
  let dom = null;

  beforeAll(async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-dist-')); // own dist: tests run CONCURRENTLY
    distro = path.join(outDir, 'public');
    await staticBuild(root, { ...nodeBinding, outDir, log: () => {} });
  }, COLD_BUILD_TIMEOUT);

  afterAll(() => {
    dom?.window.close();
  });

  it('builds the dockview chain artifacts + shared unscoped css (global body{} neutralized)', () => {
    // dependency chain became artifacts
    const deps = fs.readdirSync(path.join(distro, 'deps'));
    for (const name of ['dockview-react', 'dockview', 'dockview-core']) {
      expect(deps.some((d) => d.startsWith(`${name}@`)),
        `${name} dependency artifact built (got: ${deps.filter((x) => x.includes('dockview')).join(', ') || 'none'})`).toBeTruthy();
    }

    // dockview css — a SHARED dependency artifact, no re-scoping; the global
    // body{} is still neutralized (dead prefix class — same semantics the per-module scope had);
    // dock's own authored styles remain a per-module artifact as before
    const layoutCatalog = Object.fromEntries(readThreeTierCatalogFromDir(distro).map((e) => [e.id, e]));
    const cssDepsOf = (id) => (layoutCatalog[id]?.dependencies ?? []).filter((d) => d.startsWith('deps/') && d.endsWith('.css')).map((d) => artifactKeyOf(d, 'css'));
    const dockShared = cssDepsOf(DOCK);
    const dockviewCssRel = dockShared.find((p) => p.includes('dockview'));
    expect(dockviewCssRel, `dockview css listed among dock's shared deps (got: ${dockShared.join(', ') || 'none'})`).toBeTruthy();
    const dockviewCss = fs.readFileSync(path.join(distro, dockviewCssRel), 'utf8');
    expect(dockviewCss.includes('.dv-') || dockviewCss.includes('.dockview'), 'dockview css delivered unscoped').toBe(true);
    expect(dockviewCss.includes(`.${tileScopeClass(DOCK)} `), 'shared css is not re-scoped per module').toBe(false);
    expect(/(^|[}\n])\s*body\s*[{,]/.test(dockviewCss), 'no UNSCOPED body rule survives (neutralized)').toBe(false);
    const dockCss = fs.readFileSync(path.join(distro, artifactKeyOf(DOCK, 'css')), 'utf8');
    expect(dockCss.includes(`.${tileScopeClass(DOCK)} .dock-host`), 'module own css scoped too').toBeTruthy();
    // dockview states no font of its own, so its tabs would inherit the document's — a bare page
    // means the browser's serif default next to the kit's own blocks
    expect(dockCss.includes('font-family:ui-sans-serif') || dockCss.includes('font-family: ui-sans-serif'),
      'the host states the kit\'s font for everything the widget draws').toBe(true);
  });

  it('renders /bench headless: 3 panels from settings, authored children routed into their panels', async () => {
    const pages = JSON.parse(fs.readFileSync(path.join(distro, 'pages.json'), 'utf8'));
    const page = pages.find((p) => p.pattern === '/bench');
    expect(page, '/bench page shipped').toBeTruthy();

    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: 'http://localhost/bench',
      pretendToBeVisual: true,
    });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    if (!globalThis.MessageChannel) globalThis.MessageChannel = MessageChannel;
    // jsdom has no ResizeObserver (dockview watches host resize) — a no-op shim is enough: sizes
    // are 0 in jsdom anyway and dockview tolerates that
    class ResizeObserverShim {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = ResizeObserverShim;
    dom.window.ResizeObserver = ResizeObserverShim;

    const moduleLoader = createFileModuleLoader({ base: pathToFileURL(distro).href.replace(/\/?$/, '/'), config: page.settings && page.settings.versions });

    const refs = new Set();
    (function collect(node) {
      if (!node || !node.reference) return;
      refs.add(node.reference);
      for (const c of node.children || []) collect(c);
    })(page);
    if (page.fallback) refs.add(page.fallback);

    const fullRef = (ref) => {
      const parsed = parseBlueprintRef(ref);
      return parsed ? formatTileId(parsed) : ref;
    };
    const loader = createTileLoader(moduleLoader, (ref) => pathToFileURL(path.join(distro, artifactKeyOf(fullRef(ref)))).href);
    await Promise.all([...refs].map((ref) => loader.load(ref)));
    globalThis.__mosettaModules__ = { getModule: (ref) => loader.get(ref), loadModule: (ref) => loader.load(ref) };

    const rootEl = document.getElementById('root');
    rootEl.setAttribute('data-modules-holder', '__mosettaModules__');
    await mountRoot({ moduleLoader, loader, distro, rootEl, page });
    // the dock builds its layout AFTER the mount and fills the panels asynchronously — wait for
    // the content rather than for the clock: a fixed pause loses the race on a busy machine
    const startedAt = Date.now();
    while (!rootEl.innerHTML.includes('Page tree')) {
      if (Date.now() - startedAt > 10000) {
        throw new Error(`TIMEOUT: the dock never filled its panels (html: ${rootEl.innerHTML.slice(0, 400)})`);
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    const html = rootEl.innerHTML;
    expect(html.includes('dock-host'), 'dock module mounted').toBeTruthy();
    expect(/dv-|dockview/.test(html), 'dockview DOM present').toBeTruthy();
    for (const title of ['Explorer', 'Canvas', 'Inspector']) {
      expect(html.includes(title), `panel tab "${title}" present`).toBeTruthy();
    }
    expect(html.includes('Page tree'), 'explorer slot child (heading) rendered inside its panel').toBeTruthy();
    expect(html.includes('live-preview will appear here'), 'canvas slot child rendered').toBeTruthy();
    expect(html.includes('Node settings'), 'inspector slot child (card) rendered').toBeTruthy();
  });

  it('persists the arrangement to the ADDRESS BAR (preference, not content)', async () => {
    // the write is debounced behind the layout burst — poll the address until it lands
    const paramOf = () => new dom.window.URLSearchParams(dom.window.location.search).get('bench');
    const startedAt = Date.now();
    while (paramOf() === null) {
      if (Date.now() - startedAt > 10000) throw new Error(`TIMEOUT: no ?bench= parameter (search: ${dom.window.location.search})`);
      await new Promise((r) => setTimeout(r, 25));
    }
    const value = paramOf();
    for (const id of ['explorer', 'canvas', 'inspector']) {
      expect(value.includes(id), `the arrangement names the ${id} panel`).toBe(true);
    }
    // the compact grammar is query-legal RAW — a readable address is the point of the format
    expect(dom.window.location.search.includes('%'), 'nothing percent-encodes').toBe(false);
  });
});
