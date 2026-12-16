// SSR epic stage 3 — the REAL server render, end to end in node: CLI-built artifacts (ssr grain +
// named-register modules + deps), the page closure composed as siblings (temp dir + file://, the
// workerd module-registry emulation), the mini-System linking through the version-policy resolver,
// and the app's Component STREAMED into #root. Pins: markup of a real component inside #root,
// node-settings flow, asset URLs from the substituted import.meta.url, css links, per-render holder,
// and the degrade-to-shell path on broken closures.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { build } from '../../build/src/build.mjs';
import { artifactKeyOf, entityDirOf } from '../../build/src/moduleName.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { editorId } from './harness/editorVersion.mjs';
import { readThreeTierCatalogFromMemFs } from './helpers/threeTierFixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const APP = '@fixture/renderapp@0.0.1/main/component';
const SSR = '@fixture/renderapp@0.0.1/main/ssr';
const SCRIPT_MAIN = '@fixture/renderapp@0.0.1/main/script';
const HELLO = '@fixture/renderapp@0.0.1/hello/component';
const HEADMETA = '@fixture/renderapp@0.0.1/headmeta/component';
const ACTIONDEMO = '@fixture/renderapp@0.0.1/actiondemo/component';

describe('SSR render stage 3 (real server render into #root)', () => {
  const PAGE = {
    id: 'srv',
    reference: APP,
    pattern: '/',
    ssr: true,
    children: [
      { id: 'n1', reference: HELLO, children: [], settings: { greeting: 'ssr-greetings' } },
      { id: 'n2', reference: HEADMETA, children: [], settings: { content: 'ssr-meta-content', note: 'stays-on-the-server' } },
      { id: 'n3', reference: ACTIONDEMO, children: [], settings: {} },
    ],
  };

  let state = null;
  let artifactPath = null;
  let actionCalls = 0;
  let actionServer = null;
  let requestOrigin = '';
  let server = null;
  let origin = '';
  let CLIENT_MODULES = [];
  let PROVIDERS = null;
  let ENV = null;
  let dirSeq = 0;
  let tmp = '';
  let contentSrv = null;

  // compose an isolate exactly like the runner would: entry + closure siblings in a fresh dir
  async function composeSsr({ clientModules = CLIENT_MODULES, drop = [], failOnce } = {}) {
    const dir = path.join(tmp, String(dirSeq++));
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'module.js'), state.fs.get(`private/${artifactKeyOf(SSR)}`));
    for (const name of clientModules) {
      if (drop.includes(name)) continue;
      const code = state.fs.get(`public/${artifactPath(name.replace(/\.js$/, ''))}`);
      expect(code, `artifact for ${name} exists in the build`).toBeTruthy();
      const dest = path.join(dir, name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, code);
      if (name === failOnce + '.js') {
        // Simulate a transient failure during factory execution after native module registration.
        fs.appendFileSync(dest, `
          const entry = globalThis.__mosetta__[${JSON.stringify(failOnce)}];
          const original = entry[0];
          entry[0] = (...args) => {
            entry[0] = original;
            throw new Error('transient tile failure');
          };
        `);
      }
    }
    return (await import(pathToFileURL(path.join(dir, 'module.js')).href)).default;
  }

  beforeAll(async () => {
    state = await build(path.join(here, 'fixtures', 'renderapp'), { ...nodeBinding, log: () => {} });

    // closure via the REAL strategy pieces (@mosetta/server router/closure)
    const closureSrc = await esbuild.build({
      entryPoints: [path.resolve(here, '..', '..', 'server', 'src', 'router', 'closure.ts')],
      bundle: true, format: 'esm', platform: 'neutral', target: 'es2022', write: false,
    });
    const closureMod =
      await import(`data:text/javascript;base64,${Buffer.from(closureSrc.outputFiles[0].text).toString('base64')}`);
    artifactPath = closureMod.artifactPath;

    // the runner-origin twin: server-executed actions POST to the SAME endpoint
    // the browser uses, resolved absolutely against the ORIGINAL request's origin
    actionServer = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url.startsWith('/api/server-action/')) {
        actionCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ answer: 'srv-answer' }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise((r) => actionServer.listen(0, '127.0.0.1', r));
    requestOrigin = `http://127.0.0.1:${actionServer.address().port}`;

    // a provider over the in-memory build (styles.json + anything else the isolate fetches)
    server = http.createServer((req, res) => {
      const file = state.fs.get(`public${new URL(req.url, 'http://x').pathname}`);
      if (file === undefined) { res.writeHead(404).end(); return; }
      res.writeHead(200).end(file);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://127.0.0.1:${server.address().port}/`;

    // the graph from the three-tier catalog
    const pubModules = readThreeTierCatalogFromMemFs(state.fs, 'public');
    const graph = Object.fromEntries(pubModules.map((e) => [e.id, e.dependencies ?? []]));
    const closure = closureMod.resolveClosure(closureMod.collectSsrRefs(PAGE), graph);
    CLIENT_MODULES = closure.map((id) => `${id}.js`);

    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-ssr-render-'));

    PROVIDERS = [{ publicBase: origin, modules: pubModules }];
    ENV = {
      PROVIDERS,
      PAGE,
    };
  }, COLD_BUILD_TIMEOUT);

  afterAll(() => {
    contentSrv?.close();
    actionServer?.close();
    server?.close();
    // undici keep-alive to the mock provider — drop lingering connections
    actionServer?.closeAllConnections?.();
    server?.closeAllConnections?.();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('streams the Component into #root: markup + settings + assets + head tag + executed action', async () => {
    const ssr = await composeSsr();
    const res = await ssr.fetch(new Request(`${requestOrigin}/`), ENV);
    expect(res.status).toBe(200);
    expect(res.headers.has('x-mosetta-degraded'), 'a whole render is kept at the edge like any page').toBe(false);
    const html = await res.text();
    // #root ends where the engine's boot tail begins (the envelope, then the loader)
    const root = html.slice(html.indexOf('<div id="root"'), html.indexOf('<script id="pageContent"'));
    expect(root.includes('hello-box') && root.includes('Hello from mosetta'),
      'the hello module\'s markup is INSIDE #root — real server render, not a shell').toBeTruthy();
    expect(root.includes('ssr-greetings'), 'node-settings flow through the server render').toBeTruthy();
    expect(root.includes(`${origin}${entityDirOf(HELLO)}/icon`),
      'asset URL resolved via the substituted import.meta.url (provider URL, workerd has none)').toBeTruthy();
    expect(html.includes('id="pageContent"') && html.includes('"hostBase"'),
      'shell envelope intact around the rendered app').toBeTruthy();
    const envelope = JSON.parse(html.slice(html.indexOf('>', html.indexOf('id="pageContent"')) + 1, html.indexOf('</script>', html.indexOf('id="pageContent"'))));
    expect(envelope.children.find((c) => c.id === 'n2').settings,
      'useShippedSettings: the envelope carries what the node declared, serialized after the render').toEqual({ content: 'ssr-meta-content' });
    expect(html.indexOf('id="pageContent"') < html.indexOf('/loader.js'),
      'the envelope still precedes the loader (read synchronously by it)').toBeTruthy();
    // new-style boot — the loader rides the root script facet's folder on the PROVIDER
    // (immutable URL, no ?v=), the content-store runtime files are gone from the shell
    expect(html.includes(`${origin}${entityDirOf(SCRIPT_MAIN)}/loader.js`),
      'loader from the root script facet folder (provider, version-qualified)').toBeTruthy();
    expect(!html.includes('http://content:9/'), 'no content-store runtime references on a new-style page').toBeTruthy();
    expect(!/\$R[CX]|<template|div hidden/.test(html),
      'buffered render: everything inline, no client-patch machinery in the shipped html').toBeTruthy();
    const head = html.slice(0, html.indexOf('</head>'));
    expect(
      head.includes('name="headmeta-demo"') && head.includes('content="ssr-meta-content"')
        && head.includes('data-mosetta-head-key="headmeta-demo"'),
      'module addToHead during render → keyed tag INSIDE <head> (DI channel through Component props)',
    ).toBeTruthy();
    expect(root.includes('headmeta-box') && root.includes('ssr-meta-content'),
      'the head-writing module rendered its body too').toBeTruthy();
    // the action EXECUTED during the server render (suspense-throw waited for
    // the data), and its result rode the head channel into the cache script
    expect(root.includes('action-answer=srv-answer'), 'the page ships with the action DATA in #root').toBeTruthy();
    expect(!root.includes('action-loading'), 'no Loading state in the shipped html — the render waited').toBeTruthy();
    // the START axis: the FROM_CLIENT query ships as Loading and did NOT hit the endpoint —
    // exactly one call, the FROM_SERVER one
    expect(root.includes('client-action=loading'), 'START_FROM_CLIENT ships its Loading stub').toBeTruthy();
    expect(actionCalls, 'the isolate hit the runner-origin endpoint exactly once (FROM_SERVER only)').toBe(1);
    expect(head.includes('id="mosettaActionCache"') && head.includes('data-mosetta-head-key="mosetta-action-cache"'),
      'the action cache script shipped inside <head>').toBeTruthy();
    expect(head.includes('srv-answer') && head.includes('/greet#'),
      'the cache carries the result under the canonical query key').toBeTruthy();
    const cacheScript = head.slice(head.indexOf('id="mosettaActionCache"'), head.indexOf('</script>', head.indexOf('id="mosettaActionCache"')));
    expect(!cacheScript.includes('client'),
      'the FROM_CLIENT query is NOT in the cache — it never ran on the server').toBeTruthy();
    expect(!head.includes('evil-meta'),
      'a module write under the RESERVED key was ignored — the cache script is not clobbered').toBeTruthy();
  });

  it('flags and logs a failed Suspense boundary, then retries the tile in the same PAGE isolate', async () => {
    const ssr = await composeSsr({ failOnce: HELLO });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const render = () => ssr.fetch(new Request(requestOrigin, { headers: { 'x-mosetta-trace-id': 'ssr-retry' } }), ENV);
    try {
      const first = await render();
      const html = await first.text();
      expect(html).toContain('<!--$!-->');
      expect(html).toContain('headmeta-box');
      expect(first.headers.get('x-mosetta-degraded')).toBe('1');
      expect(error).toHaveBeenCalledWith('[mosetta ssr] render error', expect.objectContaining({
        traceId: 'ssr-retry', tile: HELLO, message: 'transient tile failure',
      }));
      const retry = await render();
      expect(retry.headers.has('x-mosetta-degraded')).toBe(false);
      const full = await retry.text();
      expect(full).toContain('hello-box');
      expect(full).not.toContain('<!--$!-->');
    } finally {
      error.mockRestore();
    }
  });

  it('isolates overlapping PAGE renders with different version policies and tile sets', async () => {
    const ssr = await composeSsr();
    const pages = [0, 1].map((i) => ({
      PROVIDERS,
      PAGE: {
        ...PAGE, children: [PAGE.children[i]],
        settings: { versions: { shared: { demo: { version: `1.0.${i}` } } } },
      },
    }));
    const render = async (i) => {
      const response = await ssr.fetch(new Request(requestOrigin), pages[i]);
      const html = await response.text();
      expect(response.headers.has('x-mosetta-degraded')).toBe(false);
      expect(html).not.toContain('<!--$!-->');
      expect(html).toContain(i ? 'headmeta-box' : 'hello-box');
    };
    await Promise.all([render(0), render(1)]);
    await Promise.all([render(1), render(0)]);
  });

  it('degrades a broken closure (missing sibling) to the empty-#root shell, never 500', async () => {
    const ssr = await composeSsr({ drop: [`${HELLO}.js`] });
    const res = await ssr.fetch(new Request('http://render:3000/'), ENV);
    expect(res.status, 'SSR failure is an optimization failure — not an error').toBe(200);
    expect(res.headers.get('x-mosetta-degraded'), 'marked for the runner: served, never kept at the edge').toBe('1');
    const html = await res.text();
    expect(html.includes('<div id="root"></div>'), 'degraded to the EMPTY shell (client will render)').toBeTruthy();
  });

  // a block of a tile palette is built over the host's packages: the catalog keeps the package
  // with the host, and the isolate is composed with the host's copy — the linker must look for it
  // there, not beside the block (the browser's resolver reads the catalog the same way)
  it('links the host\'s packages a block of another code source imports at the host', async () => {
    const SHOP = 'project/p1/shop';
    const shopBase = 'http://shop.example/code/';
    const modules = PROVIDERS[0].modules.map((e) => (e.id === HELLO || e.id === HELLO.replace(/\/component$/, '/script') ? { ...e, provider: SHOP } : e));
    const reactPackage = modules.find((e) => e.id === HELLO).dependencies.find((id) => id.startsWith('deps/@mosetta/react@'));
    expect(reactPackage, 'the block imports a package of the host').toBeTruthy();
    expect(modules.find((e) => e.id === reactPackage).provider, 'the catalog keeps it with the host').toBeUndefined();
    const ssr = await composeSsr();
    const res = await ssr.fetch(new Request(`${requestOrigin}/`), { PAGE, PROVIDERS: [{ publicBase: origin, modules }, { key: SHOP, publicBase: shopBase }] });
    expect(res.headers.has('x-mosetta-degraded'), 'the whole page rendered').toBe(false);
    const html = await res.text();
    const root = html.slice(html.indexOf('<div id="root"'), html.indexOf('<script id="pageContent"'));
    expect(root.includes('hello-box'), 'the block of the other source rendered on the server').toBe(true);
    expect(root.includes(`${shopBase}${entityDirOf(HELLO)}/icon`), 'the block itself is linked at its own source').toBe(true);
    expect(root.includes('<!--$!-->'), 'no boundary left for the client to render').toBe(false);
  });

  // shell-only parity: a non-ssr page is the degenerate case (the signal is an
  // empty COMPUTED closure, a separate CLIENT_MODULES no longer exists)
  it('renders a non-ssr page as the degenerate shell (empty #root)', async () => {
    const ssr = await composeSsr({ clientModules: [] });
    const bare = { ...ENV, PAGE: { ...PAGE, ssr: false } };
    const res = await ssr.fetch(new Request('http://render:3000/'), bare);
    expect(res.headers.has('x-mosetta-degraded'), 'a page the browser renders is whole as a shell').toBe(false);
    const html = await res.text();
    expect(html.includes('<div id="root"></div>'), 'no closure → empty #root, exactly the old shell').toBeTruthy();
  });

  // PREVIEW through the same ssr flow: the isolate renders the PER-REQUEST draft — a
  // settings edit is visible on the next request of the SAME isolate (the doc is never baked)
  it('previews via the same ssr flow: server markup + preview mark; edits visible per request', async () => {
    const draft = { ...PAGE, id: 'prev' };
    contentSrv = http.createServer((req, res) => {
      if (new URL(req.url, 'http://x').pathname === '/content/pages/prev/drafts/draft-seven7.json') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(draft));
      } else res.writeHead(404).end();
    });
    await new Promise((r) => contentSrv.listen(0, '127.0.0.1', r));
    const contentPrivate = `http://127.0.0.1:${contentSrv.address().port}/content/`;

    const ssr = await composeSsr();
    // the SITE's preview: the draft read per request through a content PROVIDER at its
    // source key, its closure linked out of what the runner composed into the isolate (COMPOSED)
    const CONTENT_PROVIDER = {
      name: 't', store: 'content', intent: 'read',
      connector: { transport: 's3', endpoint: contentPrivate.replace(/content\/$/, ''), bucket: 'content' },
    };
    const env = { PROVIDERS, CONTENT_PROVIDER, SITE: true, PREVIEW: true, COMPOSED: CLIENT_MODULES.map((n) => n.replace(/\.js$/, '')) };
    const first = await (await ssr.fetch(new Request(`${requestOrigin}/prev?previewToken=prev.draft-seven7`), env)).text();
    const firstRoot = first.slice(first.indexOf('<div id="root"'), first.indexOf('<script id="pageContent"', first.indexOf('<div id="root"')));
    expect(firstRoot.includes('ssr-greetings'), 'preview renders the draft SERVER-SIDE (same ssr flow)').toBeTruthy();
    expect(firstRoot.includes('action-answer=srv-answer'), 'preview executes actions too (WYSIWYG)').toBeTruthy();
    expect(first.includes('window.__mosettaPreview=true'), 'preview mark still present').toBeTruthy();
    expect(first.includes('"ssrRendered":true'), 'envelope: the server rendered the preview').toBeTruthy();

    // A PAGE render on the same warm engine must not replace the SITE linker's holder.
    const other = await ssr.fetch(new Request(requestOrigin), {
      PROVIDERS, PAGE: { ...PAGE, children: [PAGE.children[1]] },
    });
    expect(await other.text()).toContain('headmeta-box');

    // the draft mutates under its id (autosave) — the SAME isolate must show the edit
    draft.children[0].settings.greeting = 'ssr-edited-greeting';
    const second = await (await ssr.fetch(new Request(`${requestOrigin}/prev?previewToken=prev.draft-seven7`), env)).text();
    expect(second).not.toContain('<!--$!-->');
    expect(second).toContain('hello-box');
    expect(second.includes('ssr-edited-greeting') && !second.slice(second.indexOf('<div id="root"')).includes('"greeting":"ssr-greetings"'),
      'per-request doc: the settings edit is server-rendered by the SAME cached isolate').toBeTruthy();
    contentSrv.close();
  });

  // The EDITOR'S AGENT rides into the preview only when the canvas NAMES it (?editorBridge) and
  // only when the provider offers that entity: the URL shared with observers stays the honest
  // page, and a production distributive without the editor has nothing to attach even if asked.
  it('attaches the editor agent to an editable preview, and to nothing else', async () => {
    const BRIDGE = editorId('component', 'previewBridge');
    const draft = { ...PAGE, id: 'prev' };
    contentSrv = http.createServer((req, res) => {
      if (new URL(req.url, 'http://x').pathname === '/content/pages/prev/drafts/draft-eight8.json') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(draft));
      } else res.writeHead(404).end();
    });
    await new Promise((r) => contentSrv.listen(0, '127.0.0.1', r));
    const contentPrivate = `http://127.0.0.1:${contentSrv.address().port}/content/`;

    const ssr = await composeSsr();
    const CONTENT_PROVIDER = {
      name: 't', store: 'content', intent: 'read',
      connector: { transport: 's3', endpoint: contentPrivate.replace(/content\/$/, ''), bucket: 'content' },
    };
    // the agent as the provider offers it: a catalog entity, no artifact needed here — an
    // ssr:false node never enters the isolate's link set
    const withAgent = [{ publicBase: origin, modules: [...PROVIDERS[0].modules, { id: BRIDGE, reference: { type: 'component' }, dependencies: [] }] }];
    const env = { PROVIDERS: withAgent, CONTENT_PROVIDER, SITE: true, PREVIEW: true, COMPOSED: CLIENT_MODULES.map((n) => n.replace(/\.js$/, '')) };
    const editable = await (await ssr.fetch(new Request(`${requestOrigin}/prev?previewToken=prev.draft-eight8&editorBridge=${BRIDGE}`), env)).text();
    const envelope = JSON.parse(/<script id="pageContent" type="application\/json">([\s\S]*?)<\/script>/
      .exec(editable)[1].replace(/\\u003c/g, '<'));
    const attached = envelope.children[envelope.children.length - 1];
    expect(attached.reference, 'the agent is the root\'s last child').toBe(BRIDGE);
    expect(attached.ssr, 'opted out of server rendering — a browser-only agent').toBe(false);
    expect(editable.slice(editable.indexOf('<div id="root"'), editable.indexOf('<script id="pageContent"')).includes(BRIDGE),
      'nothing of the agent is server-rendered into #root').toBeFalsy();
    expect(Object.keys(envelope.catalog).includes(BRIDGE),
      'the agent is in the envelope\'s closure slice — the browser will load it').toBeTruthy();
    expect(editable.slice(0, editable.indexOf('<div id="root"')).includes(artifactKeyOf(BRIDGE)),
      'and it is preloaded like any other node of the tree').toBeTruthy();

    // the plain preview URL — what an observer gets — carries no agent at all
    const plain = await (await ssr.fetch(new Request(`${requestOrigin}/prev?previewToken=prev.draft-eight8`), env)).text();
    expect(plain.includes(BRIDGE), 'a shared preview stays exactly what publishing would ship').toBeFalsy();

    // an application whose provider ships no editor gets no attachment even when asked: a URL
    // picks an entity out of the catalog, it never introduces one
    const bare = { ...env, PROVIDERS };
    const noAgent = await (await ssr.fetch(new Request(`${requestOrigin}/prev?previewToken=prev.draft-eight8&editorBridge=${BRIDGE}`), bare)).text();
    expect(noAgent.includes(BRIDGE), 'not in the catalog → nothing attached, no failure').toBeFalsy();
    contentSrv.close();
  });
});
