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
import { installResolver } from '@mosetta/runtime/resolver';
import { createTileLoader } from '@mosetta/runtime/tile-loader';
import { build } from '../../build/src/build.mjs';
import { staticBuild } from '../../cli/src/staticBuild.mjs';
import { mountRoot } from './harness/mountRoot.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');
const require = createRequire(import.meta.url);

const APP = '_ns_renderfx_t_component_n_main_v_0_0_1';
const SSR = '_ns_renderfx_t_ssr_n_main_v_0_0_1';
const HELLO = '_ns_renderfx_t_component_n_hello_v_0_0_1';
const HEADMETA = '_ns_renderfx_t_component_n_headmeta_v_0_0_1';
const ACTIONDEMO = '_ns_renderfx_t_component_n_actiondemo_v_0_0_1';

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
    const dom = new JSDOM(html.replace(/<script type="systemjs-module"[^>]*><\/script>/g, ''),
      { url: 'http://localhost/', pretendToBeVisual: true });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    if (!globalThis.MessageChannel) globalThis.MessageChannel = MessageChannel;

    // fresh SystemJS per realm + the runtime wiring (resolver, safe loader, holder) — what bootstrap does
    const sysPath = require.resolve('systemjs/dist/system-node.cjs');
    const extraPath = require.resolve('systemjs/dist/extras/named-register.js');
    delete require.cache[sysPath];
    delete require.cache[extraPath];
    delete globalThis.System;
    require(sysPath);
    require(extraPath);
    const System = globalThis.System;
    const tree = JSON.parse(dom.window.document.getElementById('pageContent').textContent);
    installResolver(System, { base: pathToFileURL(distro).href.replace(/\/?$/, '/'), config: tree.settings?.versions });
    const loader = createTileLoader(System, (ref) => pathToFileURL(path.join(distro, 'modules', ref, `${ref}.js`)).href);
    const refs = new Set();
    (function walk(n) { if (n.reference) refs.add(n.reference); (n.children ?? []).forEach(walk); })(tree);
    await Promise.all([...refs].map((ref) => loader.load(ref)));
    globalThis.__mosettaModules__ = { getModule: (ref) => loader.get(ref), loadModule: (ref) => loader.load(ref) };

    const rootEl = dom.window.document.getElementById('root');
    await mountRoot({ loader, distro, rootEl, page: tree });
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
    const state = await build(root, { ...nodeBinding, log: () => {} });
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

    // the graph from the unified catalog
    const graph = Object.fromEntries(JSON.parse(state.fs.get('public/modules.json')).map((e) => [e.id, e.dependencies ?? []]));
    const CLIENT_MODULES = resolveClosure(collectSsrRefs(PAGE), graph).map((id) => `${id}.js`);
    const PROVIDERS = [{ publicBase: origin, modules: JSON.parse(state.fs.get('public/modules.json')) }];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-ssr-hydrate-'));
    fs.writeFileSync(path.join(dir, 'module.js'), state.fs.get(`private/modules/${SSR}/${SSR}.js`));
    for (const name of CLIENT_MODULES) {
      fs.writeFileSync(path.join(dir, name), state.fs.get(`public/${artifactPath(name.replace(/\.js$/, ''))}`));
    }
    const ssrModule = (await import(pathToFileURL(path.join(dir, 'module.js')).href)).default;
    serverHtml = await (await ssrModule.fetch(new Request(`${requestOrigin}/`), {
      PROVIDERS, PAGE,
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
