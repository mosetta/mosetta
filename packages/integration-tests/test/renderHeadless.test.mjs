// Headless render proof mirroring the runtime: install the resolve hook from the root
// node's settings, System.import every referenced module, expose the holder, and mount the root
// module's Component the way its script facet would (mountRoot mirrors startAndMount).
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { createTileLoader } from '@mosetta/runtime/tile-loader';
import { formatTileId, parseBlueprintRef } from '@mosetta/runtime/naming';
import { tileScopeClass } from '@mosetta/react/internal';
import { artifactKeyOf } from '../../build/src/moduleName.mjs';
import { createFileModuleLoader } from './harness/fileLoader.mjs';
import { staticBuild } from '../../cli/src/staticBuild.mjs';
import { mountRoot } from './harness/mountRoot.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');
const require = createRequire(import.meta.url);

function collectRefs(node, acc) {
  if (!node || !node.reference) return acc;
  acc.add(node.reference);
  for (const child of node.children || []) collectRefs(child, acc);
  return acc;
}

describe('headless render (script-facet mount path)', () => {
  let outDir = '';
  let distro = '';
  let page = null;
  let loader = null;
  let moduleLoader = null;

  beforeAll(async () => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-dist-')); // own dist: tests run CONCURRENTLY
    distro = path.join(outDir, 'public');
    // dist is gitignored and NOT rebuilt by other tests — build fresh or silently test stale artifacts
    await staticBuild(root, { ...nodeBinding, outDir, log: () => {} });

    // the static distributive ships pages.json (array), not the per-file pages/ collection
    const pages = JSON.parse(fs.readFileSync(path.join(distro, 'pages.json'), 'utf8'));
    page = pages.find((p) => p.pattern === '/') || pages[0];

    const dom = new JSDOM(
      `<!doctype html><html><body><div id="root"></div>`
        + `<script id="pageContent" type="application/json">${JSON.stringify(page)}</script></body></html>`,
      { url: 'http://localhost/', pretendToBeVisual: true },
    );
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    if (!globalThis.MessageChannel) globalThis.MessageChannel = MessageChannel;

    const base = pathToFileURL(distro).href.replace(/\/?$/, '/');
    moduleLoader = createFileModuleLoader({ base, config: page.settings && page.settings.versions });

    const refs = collectRefs(page, new Set());
    if (page.fallback) refs.add(page.fallback);

    const fullRef = (ref) => {
      const parsed = parseBlueprintRef(ref);
      return parsed ? formatTileId(parsed) : ref;
    };
    const moduleUrl = (ref) => pathToFileURL(path.join(distro, artifactKeyOf(fullRef(ref)))).href;

    loader = createTileLoader(moduleLoader, (ref) => moduleUrl(ref));
    await Promise.all([...refs].map((ref) => loader.load(ref)));
  }, COLD_BUILD_TIMEOUT);

  afterAll(() => {
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  it('mounts the child tree via root Component; scope + asset + node-settings verified', async () => {
    const HOLDER = '__mosettaModules__';
    globalThis[HOLDER] = {
      getModule: (ref) => loader.get(ref),
      loadModule: (ref) => loader.load(ref),
    };

    const rootEl = document.getElementById('root');
    rootEl.setAttribute('data-modules-holder', HOLDER);

    const app = loader.get(page.reference);
    expect(typeof app.module.Component, 'root is a component module exporting Component').toBe('function');
    await mountRoot({ moduleLoader, loader, distro, rootEl, page });

    await new Promise((r) => setTimeout(r, 100)); // flush concurrent render

    const helloRef = page.children[0].reference;
    const html = rootEl.innerHTML;
    expect(html.includes('Hello from mosetta'), 'rendered output must contain the hello content').toBe(true);
    expect(html.includes('@fixture/renderapp/hello'), 'rendered reference line present').toBe(true);
    expect(html.includes('hello-box'), 'component markup present').toBe(true);
    expect(html.includes('display: contents'), 'scope wrapper (display:contents) present').toBe(true);
    expect(html.includes(tileScopeClass(helloRef)), 'scope wrapper carries the child module reference class').toBe(true);
    expect(html, 'JS-imported asset resolved to hashed url').toMatch(/icon_[0-9a-f]{8}\.svg/);
    // node-settings: node.settings from the page tree reach the component via useSettings
    // AS-IS (no defaultSettings merge — 'hello-default' must NOT appear, the node's value must)
    expect(html.includes('greetings-from-node-settings'), 'useSettings() delivered node.settings to the component').toBe(true);
    expect(html.includes('hello-default'), 'defaultSettings is a seed, never merged at runtime').toBe(false);
  });
});
