// Boot-through-entries e2e: the REAL new start chain, no manual replication — jsdom
// executes the SSG page as a browser would: #pageContent → the co-located loader (systemjs +
// named-register + resolver prolog) → `systemjs-module` entries. Pins: the root's script facet
// mounted the tree (startAndMount → hydrateRoot over the empty SSG #root), a NON-root early
// script facet executed, the holder is wired, and the double-mount guard warns + skips.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { MessageChannel } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { staticBuild } from '../../cli/src/staticBuild.mjs';
import { artifactKeyOf, entityDirOf } from '../../build/src/moduleName.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');

const SCRIPT_MAIN = '@fixture/renderapp@0.0.1/main/script';
const SCRIPT_HELLO = '@fixture/renderapp@0.0.1/hello/script';
const HELLO_CMP = '@fixture/renderapp@0.0.1/hello/component';
const HOST_ONLY_DEP = 'deps/host-only@1.0.0';
const PALETTE_BLOCK = 'palette@0.0.1/block/component';

describe('boot-through-entries e2e', () => {
  let distro = '';
  let server = null;
  let origin = '';
  let dom = null;
  let window = null;
  let html = '';
  const warns = [];

  async function until(what, cond, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (cond()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.fail(`timeout: ${what}`);
  }

  beforeAll(async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-dist-')); // own dist: tests run CONCURRENTLY
    await staticBuild(root, { ...nodeBinding, outDir, log: () => {} });
    distro = path.join(outDir, 'public');
    // a TILE PALETTE beside the host (another code source): its block imports a package that only
    // the host keeps, at a version the page's catalog slice does not name — the workbench previews
    // such blocks (and places them on drafts) outside the page's catalog
    const kept = (dir, id, js, descriptor) => {
      const jsFile = path.join(dir, artifactKeyOf(id, 'js'));
      const jsonFile = path.join(dir, artifactKeyOf(id, 'json'));
      fs.mkdirSync(path.dirname(jsFile), { recursive: true });
      fs.writeFileSync(jsFile, js);
      fs.writeFileSync(jsonFile, JSON.stringify(descriptor));
    };
    kept(distro, HOST_ONLY_DEP, `(globalThis.__mosetta__=globalThis.__mosetta__||{})[${JSON.stringify(HOST_ONLY_DEP)}]=[function(_r,e){e.__esModule=true;e.answer=42;},[]];`, { id: HOST_ONLY_DEP });
    kept(path.join(distro, 'palette'), PALETTE_BLOCK,
      `(globalThis.__mosetta__=globalThis.__mosetta__||{})[${JSON.stringify(PALETTE_BLOCK)}]=[function(r,e){var dep=r(${JSON.stringify(HOST_ONLY_DEP)});e.__esModule=true;e.default={answer:dep.answer};},[${JSON.stringify(HOST_ONLY_DEP)}]];`,
      { id: PALETTE_BLOCK, dependencies: [HOST_ONLY_DEP] });

    // a plain static provider over the dist (correct content-types — jsdom executes by type)
    const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css', '.svg': 'image/svg+xml' };
    server = http.createServer((req, res) => {
      const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\//, '') || 'home.html';
      const file = path.join(distro, rel);
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' }).end(fs.readFileSync(file));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://127.0.0.1:${server.address().port}`;

    dom = await JSDOM.fromURL(`${origin}/home.html`, {
      resources: 'usable',
      runScripts: 'dangerously',
      pretendToBeVisual: true,
      beforeParse(win) {
        // jsdom provides neither fetch nor MessageChannel in the realm — bridge node's
        win.fetch = (input, init) => globalThis.fetch(input, init);
        win.MessageChannel = MessageChannel;
        const origWarn = win.console.warn.bind(win.console);
        win.console.warn = (...args) => { warns.push(args.map(String).join(' ')); origWarn(...args); };
      },
    });
    window = dom.window;
    html = fs.readFileSync(path.join(distro, 'home.html'), 'utf8');
  }, COLD_BUILD_TIMEOUT);

  afterAll(() => {
    window?.close();
    server?.close();
  });

  it('ships the SSG shell boot tags in contract order: pageContent → loader → entries', () => {
    assert.ok(html.indexOf('id="pageContent"') < html.indexOf(`${entityDirOf(SCRIPT_MAIN)}/loader.js`), '#pageContent precedes the loader');
    // every boot url is content-addressed: the artifact's hash rides in the query
    assert.ok(html.includes(`type="mosetta-module" src="${artifactKeyOf(SCRIPT_MAIN, 'js')}?v=`), 'root entry tag shipped, content-addressed');
    assert.ok(html.includes(`type="mosetta-module" src="${artifactKeyOf(SCRIPT_HELLO, 'js')}?v=`), 'early-script entry tag shipped, content-addressed');
  });

  it('executes the early script facet (non-root module code ran at page load)', async () => {
    await until('early script facet executes', () => window.__helloEarlyScript === true);
  });

  it('mounts the tree through the real chain via the root script facet', async () => {
    // the root's script facet booted the page: startAndMount → start() → hydrateRoot; the SSG
    // #root is empty → the mirror pass is all-holes, content fills in after mount
    await until('root Component mounts the tree', () => window.document.getElementById('root').innerHTML.includes('Hello from mosetta'));
    const rootEl = window.document.getElementById('root');
    expect(rootEl.innerHTML.includes('hello-box'), 'child component markup rendered').toBeTruthy();
    expect(rootEl.getAttribute('data-modules-holder'), 'holder wired by start()').toBe('__mosettaModules__');
    expect(window.__mosettaModules__.getModule('@fixture/renderapp@0.0.1/hello'), 'holder serves tree modules').toBeTruthy();
  });

  it('warns + skips on double mount, DOM intact', async () => {
    // the double-mount guard: a second mounting facet warns + skips — the DOM is
    // left untouched. Exercised through the SAME SystemJS space (the @mosetta/react/start
    // artifact).
    const workspaceReactVersion = JSON.parse(fs.readFileSync(path.join(here, '..', '..', 'react', 'package.json'), 'utf8')).version;
    const startDep = fs.readdirSync(path.join(distro, 'deps', '@mosetta'))
      .find((d) => d === `react@${workspaceReactVersion}`);
    expect(startDep, '@mosetta/react/start dependency artifact shipped').toBeTruthy();
    const ns = await window.__mosettaLoader__.import(`${origin}/deps/@mosetta/${startDep}/start.js`);
    const rootEl = window.document.getElementById('root');
    const before = rootEl.innerHTML;
    await ns.startAndMount();
    expect(warns.some((w) => w.includes('already mounted')), 'second startAndMount warned').toBeTruthy();
    expect(rootEl.innerHTML, 'second startAndMount did NOT remount (DOM untouched)').toBe(before);
  });

  it('a block of another code source, outside the page\'s catalog, loads with a package only the host keeps — read where its descriptor lies, not beside the block', async () => {
    await until('holder wired', () => Boolean(window.__mosettaModules__));
    const loaded = await window.__mosettaModules__.loadModule(PALETTE_BLOCK, `${origin}/palette/`);
    expect(loaded.error, 'no load error').toBeUndefined();
    expect(loaded.module?.answer, 'the block ran over the host\'s package').toBe(42);
  });

  it('dedupes declared css: single link, runtime deduped against the shell', () => {
    // css dedup: the shell DECLARED hello's stylesheet; the runtime's ensureCss
    // must recognize it by resolved URL and not inject a twin
    const cssLinks = [...window.document.querySelectorAll('link[rel="stylesheet"]')]
      .filter((l) => l.href.includes(artifactKeyOf(HELLO_CMP, 'css')));
    expect(cssLinks.length, 'exactly ONE stylesheet link for the styled module (shell-declared, runtime deduped)').toBe(1);
    expect(html.includes('<link rel="preload" as="script"'), 'SSG shell ships preload hints').toBeTruthy();
  });
});
