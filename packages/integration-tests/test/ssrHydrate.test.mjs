// SSR epic stage 4 — HYDRATION with holes, end to end: the server renders the effective-ssr part
// of the tree (ssr:false branch = hole), the client calls hydrateRoot UNCONDITIONALLY, the first
// render is the MIRROR PASS (holes render null → exact parity with server HTML), and after mount
// the holes fill in. Pins: no hydration errors on the console (both the ssr page AND the
// empty-shell case), server markup excludes the hole, post-mount DOM includes it.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import esbuild from 'esbuild';
import { JSDOM } from 'jsdom';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTileLoader } from '@mosetta/runtime/tile-loader';
import { createFileModuleLoader } from './harness/fileLoader.mjs';
import { build } from '../../build/src/build.mjs';
import { evaluateModule } from '../../cli/src/evaluate.mjs';
import { staticBuild } from '../../cli/src/staticBuild.mjs';
import { artifactKeyOf } from '../../build/src/moduleName.mjs';
import { mountRoot } from './harness/mountRoot.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { readThreeTierCatalogFromMemFs } from './helpers/threeTierFixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');
const require = createRequire(import.meta.url);

const APP = '@fixture/renderapp@0.0.1/main/component';
const SSR = '@fixture/renderapp@0.0.1/main/ssr';
const HELLO = '@fixture/renderapp@0.0.1/hello/component';
const CHOICE = '@fixture/renderapp@0.0.1/choice/component';
const COUNTER = '@fixture/renderapp@0.0.1/counter/component';
const HEADMETA = '@fixture/renderapp@0.0.1/headmeta/component';
const ACTIONDEMO = '@fixture/renderapp@0.0.1/actiondemo/component';

describe('SSR hydration stage 4 (mirror pass with holes)', () => {
  // root ssr:true; n1 server-rendered; n2 is the SAME module but opted out → a HOLE;
  // n3 writes a head tag through the channel (server collects, client upserts);
  // n4 executes a server action — its result must seed the client from the head cache (stage 4)
  const PAGE = {
    id: 'srv',
    reference: APP,
    pattern: '/',
    ssr: true,
    children: [
      { id: 'n1', reference: HELLO, children: [], settings: { greeting: 'hydra-server' } },
      { id: 'n2', reference: HELLO, ssr: false, children: [], settings: { greeting: 'hole-client' } },
      { id: 'n3', reference: HEADMETA, children: [], settings: { content: 'hydra-meta' } },
      { id: 'n4', reference: ACTIONDEMO, children: [], settings: {} },
    ],
  };

  const variantPage = {
    ...PAGE,
    children: [...PAGE.children, {
      id: 'switch', reference: CHOICE, settings: { key: '@acme/test:hero', fallback: 'A' },
      children: [
        { id: 'counter', reference: COUNTER, slot: 'A', children: [] },
        { id: 'selected', reference: HELLO, slot: 'B', children: [], settings: { greeting: 'selected-B' } },
      ],
    }],
  };

  let actionCalls = 0;
  let actionServer = null;
  let requestOrigin = '';
  let realFetch = null;
  // fetches started and not yet answered: an answered request has already been counted by the
  // action server, so zero makes the call count final
  let fetchesInFlight = 0;
  let server = null;
  let dir = '';
  let outDir = '';
  let distro = '';
  let serverHtml = '';
  const hydrationErrors = [];
  let origError = null;

  // wait by observation, never by a fixed sleep: under the full suite (many workerd processes at
  // once) the hydration commit, the post-mount hole fill-in and the client fetch round-trip overrun
  // any fixed window. The deadline only ends the wait — the assertions then say what never happened
  async function settle(cond, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  }

  async function startClient(html) {
    // this harness replicates the boot MANUALLY (resolver/loader/holder/mount below) to pin
    // hydration semantics; strip the new-style entry tags or system-node's
    // processScripts would ALSO auto-import them over the mock origin — the real
    // boot-through-entries path is pinned by its own e2e (stage 5)
    const dom = new JSDOM(html.replace(/<script type="mosetta-module"[^>]*><\/script>/g, ''),
      { url: 'http://localhost/', pretendToBeVisual: true });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    if (!globalThis.MessageChannel) globalThis.MessageChannel = MessageChannel;

    const tree = JSON.parse(dom.window.document.getElementById('pageContent').textContent);
    const moduleLoader = createFileModuleLoader({ base: pathToFileURL(distro).href.replace(/\/?$/, '/'), config: tree.settings?.versions });
    const loader = createTileLoader(moduleLoader, (ref) => pathToFileURL(path.join(distro, artifactKeyOf(ref))).href);
    const refs = new Set();
    (function walk(n) { if (n.reference) refs.add(n.reference); (n.children ?? []).forEach(walk); })(tree);
    await Promise.all([...refs].map((ref) => loader.load(ref)));
    globalThis.__mosettaModules__ = { getModule: (ref) => loader.get(ref), loadModule: (ref) => loader.load(ref) };

    const rootEl = dom.window.document.getElementById('root');
    await mountRoot({ moduleLoader, loader, distro, rootEl, page: tree });
    // settled: the hole filled in (the post-mount render ran, so hydration committed), no query
    // shows its Loading stub, and every fetch the client started has been answered
    await settle(() => {
      const rendered = rootEl.innerHTML;
      return rendered.includes('hole-client') && !rendered.includes('action-loading')
        && !rendered.includes('client-action=loading') && fetchesInFlight === 0;
    });
    return rootEl;
  }

  beforeAll(async () => {
    // the runner-origin twin: the server render executes the action against it; after hydration the
    // call count must NOT grow — the client render is fed by the head cache, not a refetch
    actionServer = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url.startsWith('/api/server-action/')) {
        actionCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ answer: 'hydra-answer' }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise((r) => actionServer.listen(0, '127.0.0.1', r));
    requestOrigin = `http://127.0.0.1:${actionServer.address().port}`;

    // browser-relative route emulation: in a real browser fetch('/api/...') resolves against the
    // page origin; node's fetch cannot — rebase relative routes onto the action server, so the
    // client-started FROM_CLIENT query actually reaches the endpoint after hydration
    realFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = (input, init) => {
      fetchesInFlight += 1;
      const answer = realFetch(typeof input === 'string' && input.startsWith('/') ? `${requestOrigin}${input}` : input, init);
      const done = () => { fetchesInFlight -= 1; };
      answer.then(done, done);
      return answer;
    };

    // ---- server side: real build → composed ssr isolate → HTML (same rig as ssrRender)
    const state = await build(root, { ...nodeBinding, evaluate: evaluateModule, log: () => {} });
    const closureSrc = await esbuild.build({
      entryPoints: [path.resolve(here, '..', '..', 'server', 'src', 'router', 'closure.ts')],
      bundle: true, format: 'esm', platform: 'neutral', target: 'es2022', write: false,
    });
    const { collectSsrRefs, resolveClosure, artifactPath } =
      await import(`data:text/javascript;base64,${Buffer.from(closureSrc.outputFiles[0].text).toString('base64')}`);

    server = http.createServer((req, res) => {
      const file = state.fs.get(`public${new URL(req.url, 'http://x').pathname}`);
      if (file === undefined) { res.writeHead(404).end(); return; }
      res.writeHead(200).end(file);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${server.address().port}/`;

    // the graph from the three-tier catalog
    const pubModules = readThreeTierCatalogFromMemFs(state.fs, 'public');
    expect(pubModules.find((m) => m.id === CHOICE)?.variantSlotSwitch).toEqual({ settingKey: 'key', defaultBranchKey: 'fallback' });
    const graph = Object.fromEntries(pubModules.map((e) => [e.id, e.dependencies ?? []]));
    // The losing branch has a stylesheet and script, but its code is intentionally unavailable
    // in the SSR isolate. Linking it even once would degrade the whole page to a client shell.
    pubModules.find((m) => m.id === COUNTER).assets = ['loser.css'];
    pubModules.push({ id: COUNTER.replace('/component', '/script') });
    const CLIENT_MODULES = resolveClosure(collectSsrRefs(variantPage), graph).filter((id) => id !== COUNTER).map((id) => `${id}.js`);
    const PROVIDERS = [{ publicBase: origin, modules: pubModules }];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-ssr-hydrate-'));
    fs.writeFileSync(path.join(dir, 'module.js'), state.fs.get(`private/${artifactKeyOf(SSR)}`));
    for (const name of CLIENT_MODULES) {
      const dest = path.join(dir, name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, state.fs.get(`public/${artifactPath(name.replace(/\.js$/, ''))}`));
    }
    const ssrModule = (await import(pathToFileURL(path.join(dir, 'module.js')).href)).default;
    const request = new Request(`${requestOrigin}/`, { headers: { 'X-Mosetta-Variants': '@acme/test:hero=B' } });
    serverHtml = await (await ssrModule.fetch(request, {
      PROVIDERS, PAGE: variantPage,
    })).text();

    // ---- client side: jsdom over the SERVER html, modules from the static dist, unconditional hydrate
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-dist-')); // own dist: tests run CONCURRENTLY
    await staticBuild(root, { ...nodeBinding, outDir, log: () => {} });
    distro = path.join(outDir, 'public');

    origError = console.error;
    console.error = (...args) => {
      if (args.some((a) => /hydrat/i.test(String(a)))) hydrationErrors.push(args);
      origError(...args);
    };
  }, 2 * COLD_BUILD_TIMEOUT);

  afterAll(() => {
    if (origError) console.error = origError;
    if (realFetch) globalThis.fetch = realFetch;
    actionServer?.close();
    server?.close();
    // undici keep-alive to the mock provider — drop lingering connections
    actionServer?.closeAllConnections?.();
    server?.closeAllConnections?.();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  it('server HTML: rendered node present, hole absent, ssrRendered stamped, action data + cache', () => {
    // judge by the RENDERED #root slice — the #pageContent JSON (appended after it) legitimately
    // carries the whole doc
    const rootStart = serverHtml.indexOf('<div id="root"');
    const serverRoot = serverHtml.slice(rootStart, serverHtml.indexOf('<script id="pageContent"', rootStart));
    expect(serverRoot).toContain('selected-B');
    expect(serverHtml).toContain('"variants":{"@acme/test:hero":"B"}');
    expect(serverHtml).not.toContain('/counter/');
    expect(serverHtml).not.toContain('loser.css');
    expect(serverRoot.includes('hydra-server'), 'server rendered the effective-ssr node').toBeTruthy();
    expect(!serverRoot.includes('hole-client'), 'the ssr:false branch is a HOLE in server HTML').toBeTruthy();
    expect(serverHtml.includes('"ssrRendered":true'), 'the envelope says the server actually rendered').toBeTruthy();
    expect(serverRoot.includes('action-answer=hydra-answer') && actionCalls === 1,
      'the server executed the FROM_SERVER action once and shipped the DATA').toBeTruthy();
    expect(serverRoot.includes('client-action=loading'),
      'the FROM_CLIENT query shipped as Loading — the server did not pay for it').toBeTruthy();
    expect(serverHtml.slice(0, serverHtml.indexOf('</head>')).includes('id="mosettaActionCache"'),
      'the action cache script shipped in <head>').toBeTruthy();
  });

  it('hydrates over server HTML: clean, hole filled in, head tag upserted, action seeded (no refetch)', async () => {
    expect(serverHtml.slice(0, serverHtml.indexOf('</head>')).includes('data-mosetta-head-key="headmeta-demo"'),
      'server head carries the keyed tag of the head-writing module').toBeTruthy();
    const rootEl = await startClient(serverHtml);
    const html = rootEl.innerHTML;
    expect(html).toContain('selected-B');
    expect(html).not.toContain('data-counter');
    expect(html.includes('hydra-server'), 'server-rendered node survived hydration').toBeTruthy();
    expect(html.includes('hole-client'), 'the ssr:false hole filled in after mount (client render)').toBeTruthy();
    expect(hydrationErrors.length,
      `NO hydration errors expected, got: ${hydrationErrors.map((a) => a[0]).join(' | ')}`).toBe(0);
    // the client re-write UPSERTS over the server tag by key — exactly ONE tag, fresh content
    const keyed = [...globalThis.document.head.querySelectorAll('[data-mosetta-head-key="headmeta-demo"]')];
    expect(keyed.length, 'client addToHead REPLACED the server tag (no duplicates)').toBe(1);
    expect(keyed[0].getAttribute('content'), 'the upserted tag carries the settings value').toBe('hydra-meta');
    // stage 4: the head cache SEEDED the client query — the hydrated DOM shows the server's data
    // (zero hydration errors above already proves the first render matched, i.e. no Loading flash)
    expect(html.includes('action-answer=hydra-answer'), 'action data survived hydration via the seed').toBeTruthy();
    // the start axis after hydration: FROM_SERVER was fed by the seed (no refetch), FROM_CLIENT
    // started on the client and fetched its own data
    expect(html.includes('client-action=hydra-answer'), 'FROM_CLIENT fetched after hydration').toBeTruthy();
    expect(actionCalls, 'exactly one server call (FROM_SERVER) + one client call (FROM_CLIENT)').toBe(2);
    // the reserved-key guard holds on the CLIENT too: the shipped cache script is untouched
    const cacheTags = [...globalThis.document.head.querySelectorAll('[data-mosetta-head-key="mosetta-action-cache"]')];
    expect(cacheTags.length, 'exactly one cache script in head').toBe(1);
    expect(cacheTags[0].textContent.includes('hydra-answer') && !cacheTags[0].outerHTML.includes('evil-meta'),
      'the client render did NOT clobber the reserved cache entry').toBeTruthy();
  });

  it('shell case: unconditional hydrateRoot over an empty #root — clean, full client render + head append', async () => {
    const shellPage = { ...PAGE, id: 'spa' };
    delete shellPage.ssr;
    const shellHtml = '<!doctype html><html><body><div id="root"></div>'
      + `<script id="pageContent" type="application/json">${JSON.stringify(shellPage)}</script></body></html>`;
    const rootEl = await startClient(shellHtml);
    const html = rootEl.innerHTML;
    expect(html.includes('hydra-server') && html.includes('hole-client'),
      'shell case: everything client-renders after the mirror pass').toBeTruthy();
    expect(hydrationErrors.length, 'empty-#root hydration is CLEAN (all-holes first pass)').toBe(0);
    // no server copy to replace → the DOM twin APPENDS the tag after the client render
    const keyed = [...globalThis.document.head.querySelectorAll('[data-mosetta-head-key="headmeta-demo"]')];
    expect(keyed.length, 'shell case: client addToHead appended exactly one keyed tag').toBe(1);
  });
});
