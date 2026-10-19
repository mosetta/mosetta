// The shell as a DEGENERATE SSR CASE. defineSsrModule (the ssr facet of an app module)
// renders the <html> shell via react.createElement + renderToReadableStream — byte-for-byte the
// same CONTRACT the string ShellRenderer served (scripts, pageContent JSON, empty #root, preview
// mark, livereload by flag), but as a regular module of the protocol composed by the runner with
// the universal glue. Exercised on REAL CLI-built artifacts (default grain + custom override).
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildSsrModule } from '../../build/src/buildServer.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { fileSystem } = nodeBinding;
// sourceBase is the APP being built, as in a real build: the GENERATED ssr grain imports the
// binding's definer (@mosetta/react/ssr), and which binding renders a page is the app's choice —
// so it resolves from the app's directory, not the framework's
const buildOpts = {
  resolver: nodeBinding.resolver,
  engine: nodeBinding.engine,
  frameworkDir: nodeBinding.frameworkDir,
  sourceBase: path.join(here, 'fixtures', 'renderapp'),
};
const importCode = (code) =>
  import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);

const PAGE = {
  id: 'home',
  reference: '_ns_app_t_component_n_main_v_0_0_1',
  pattern: '/',
  children: [{ id: 'n1', reference: '_ns_x_t_component_n_hero_v_1', children: [] }],
};
const DRAFT = { id: 'home', pattern: '/', children: [{ id: 'n2', reference: '_ns_x_t_component_n_draftonly_v_1', children: [] }] };

describe('shell as a degenerate ssr module', () => {
  let dflt = null;
  let ssr = null;
  let previewServer = null;

  beforeAll(async () => {
    // build the DEFAULT grain (no <name>.ssr.tsx next to the root component file)
    dflt = await buildSsrModule(
      fileSystem,
      { file: path.join(here, 'fixtures', 'renderapp', 'modules', 'main', 'main.component.tsx'), name: 'main', namespace: 'renderfx', version: '0.0.1' },
      buildOpts,
    );
    ({ default: ssr } = await importCode(dflt.jsCode));
  }, 120_000);

  afterAll(() => {
    previewServer?.close();
  });

  it('builds the default ssr grain (react + react-dom/server bundled in)', () => {
    expect(dflt.custom, 'renderapp has no ssr grain → default generated').toBe(false);
    expect(dflt.full, 'ssr facet shares ns/name/version, type differs').toBe('_ns_renderfx_t_ssr_n_main_v_0_0_1');
    expect(/^\s*import\s/m.test(dflt.jsCode), 'self-contained monolith').toBe(false);
    expect(/process\.env\.NODE_ENV/.test(dflt.jsCode), 'NODE_ENV inlined (workerd has no process)').toBe(false);
  });

  it('renders the live shell: doctype, hostBase stamp, empty #root, no livereload, no boot scripts without a facet', async () => {
    // live mode: env.PAGE → the shell (livereload lives in the dev prolog, not the shell)
    const res = await ssr.fetch(new Request('http://render:3000/'), {
      PROVIDERS: [{ publicBase: 'http://prov:4321/' }], PAGE,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const html = await res.text();
    expect(html.startsWith('<!doctype html>'), 'doctype prepended to the react stream').toBe(true);
    // an unreachable provider manifest → root facet unknown → NO boot scripts at all
    // (page data still embedded; the fetch path warns) — no root-level runtime files exist anymore
    expect(
      !html.includes('system.js') && !html.includes('bootstrap.js'),
      'no boot scripts when the root has no listed script facet',
    ).toBe(true);
    expect(
      html.includes('&quot;hostBase&quot;:&quot;http://prov:4321/&quot;') || html.includes('"hostBase":"http://prov:4321/"'),
      'the shell enriches the embedded doc with the resolved hostBase (the stored doc stays env-agnostic)',
    ).toBe(true);
    expect(html.includes('id="pageContent"') && html.includes('_ns_x_t_component_n_hero_v_1'), 'page doc embedded as JSON').toBe(true);
    expect(html.includes('<div id="root"></div>'), '#root is EMPTY — Component render joins with the SSR epic').toBe(true);
    expect(html.includes('EventSource'), 'shell carries NO livereload (the dev prolog listens to SSE itself)').toBe(false);
    expect(html.includes('__mosettaPreview'), 'no preview mark on live pages').toBe(false);
  });

  it('emits the new-style boot: pageContent → co-located loader → entries; preload closure + declared css', async () => {
    // new-style boot: the provider's single modules.json carries
    // script facets, css assets and graph edges → #pageContent first, the co-located loader,
    // systemjs-module entries, NO bootstrap.js
    const SCRIPTS = ['_ns_renderfx_t_script_n_main_v_0_0_1', '_ns_renderfx_t_script_n_hello_v_0_0_1'];
    const CATALOG = [ // entry → runtime/react → react-dom/client (the preload closure walks edges)
      { id: SCRIPTS[0], dependencies: ['_ns_package_t_package_n_a_mosetta_runtime_react_v_0_0_1'] },
      { id: SCRIPTS[1] },
      { id: '_ns_package_t_package_n_a_mosetta_runtime_react_v_0_0_1', reference: { type: 'package' }, dependencies: ['_ns_package_t_package_n_react-dom_client_v_19_2_0'] },
      { id: '_ns_package_t_package_n_react-dom_client_v_19_2_0', reference: { type: 'package' } },
      { id: '_ns_renderfx_t_component_n_hello_v_0_0_1', assets: ['_ns_renderfx_t_component_n_hello_v_0_0_1.css'] },
    ];
    // the catalog arrives as a SNAPSHOT in env (the isolate fetches nothing) — no http provider needed
    const origin = 'http://prov:4321/';
    const NEW_PAGE = {
      id: 'home',
      reference: '_ns_renderfx_t_component_n_main_v_0_0_1',
      pattern: '/',
      children: [
        { id: 'n1', reference: '_ns_renderfx_t_component_n_hello_v_0_0_1', children: [] },
        { id: 'n2', reference: '_ns_x_t_component_n_hero_v_1', children: [] },
      ],
    };
    const res = await ssr.fetch(new Request('http://render:3000/'), {
      PROVIDERS: [{ publicBase: origin, modules: CATALOG }], PAGE: NEW_PAGE,
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    const loader = `${origin}modules/${SCRIPTS[0]}/system.js`;
    expect(html.includes(`<script src="${loader}" crossorigin="anonymous">`), 'loader from the ROOT script facet folder (immutable URL, no ?v=), fetched with CORS').toBe(true);
    expect(html.includes(`type="systemjs-module" src="${origin}modules/${SCRIPTS[0]}/${SCRIPTS[0]}.js"`), 'root script facet entry tag').toBe(true);
    expect(html.includes(`type="systemjs-module" src="${origin}modules/${SCRIPTS[1]}/${SCRIPTS[1]}.js"`), 'child script facet entry tag').toBe(true);
    expect(html.includes('_ns_x_t_script_n_hero_v_1'), 'module without a listed facet emits no entry').toBe(false);
    expect(html.indexOf('id="pageContent"') < html.indexOf(loader), '#pageContent precedes the loader (the prolog reads it)').toBe(true);
    expect(html.indexOf(loader) < html.indexOf('systemjs-module'), 'loader precedes the entries').toBe(true);
    expect(html.includes('bootstrap.js'), 'legacy runtime refs gone from the new-style shell').toBe(false);
    expect(html.includes('EventSource'), 'no livereload in the shell').toBe(false);
    // the DECLARED browser closure: preload hints walk the dependency graph…
    expect(
      html.includes(`<link rel="preload" as="script" href="${origin}modules/${SCRIPTS[0]}/${SCRIPTS[0]}.js"`),
      'entry artifact preloaded',
    ).toBe(true);
    expect(
      html.includes(`href="${origin}modules/_ns_package_t_package_n_react-dom_client_v_19_2_0/`),
      'TRANSITIVE dependency preloaded (graph edge of a graph edge)',
    ).toBe(true);
    expect(
      html.includes(`href="${origin}modules/_ns_renderfx_t_component_n_hello_v_0_0_1/`),
      'non-lazy tree module preloaded',
    ).toBe(true);
    // …and the stylesheet of a styled tree module is declared even though NOTHING was server-rendered
    expect(
      html.includes(`<link rel="stylesheet" href="${origin}modules/_ns_renderfx_t_component_n_hello_v_0_0_1/_ns_renderfx_t_component_n_hello_v_0_0_1.css"`),
      'styled non-lazy module gets a shell stylesheet (not just the ssr closure)',
    ).toBe(true);
    // …fetched with CORS though it has no hash: the copy the browser keeps carries the CORS headers
    expect(
      /<link rel="stylesheet" href="[^"]*_ns_renderfx_t_component_n_hello_v_0_0_1\.css" crossorigin="anonymous"\/?>/.test(html),
      'a stylesheet without a hash is fetched with CORS too',
    ).toBe(true);
  });

  it('a page of two code sources: another source\'s entities link at its base, the envelope names it', async () => {
    // the runner merged the catalogs: an entity of another source carries its key; the snapshot
    // names every source, the host first
    const SHOP = 'project/p1/shop';
    const shopBase = 'http://shop.example/code/';
    const origin = 'http://prov:4321/';
    const ROOT_SCRIPT = '_ns_renderfx_t_script_n_main_v_0_0_1';
    const CARD = '_ns_acme_t_component_n_card_v_1';
    const CARD_SCRIPT = '_ns_acme_t_script_n_card_v_1';
    const CATALOG = [
      { id: ROOT_SCRIPT },
      { id: CARD, assets: [`${CARD}.css`], provider: SHOP },
      { id: CARD_SCRIPT, provider: SHOP },
    ];
    const PAGE2 = { id: 'home', reference: '_ns_renderfx_t_component_n_main_v_0_0_1', pattern: '/', children: [{ id: 'c', reference: CARD, children: [] }] };
    const res = await ssr.fetch(new Request('http://render:3000/'), {
      PROVIDERS: [{ key: 'host', publicBase: origin, modules: CATALOG }, { key: SHOP, publicBase: 'http://shop.example/code' }], PAGE: PAGE2,
    });
    const html = await res.text();
    expect(html.includes(`<script src="${origin}modules/${ROOT_SCRIPT}/system.js"`), 'the host\'s loader at the host\'s base').toBe(true);
    expect(html.includes(`type="systemjs-module" src="${shopBase}modules/${CARD_SCRIPT}/${CARD_SCRIPT}.js"`), 'an entry of shop at shop\'s base').toBe(true);
    expect(html.includes(`<link rel="preload" as="script" href="${shopBase}modules/${CARD}/${CARD}.js"`), 'a block of shop preloaded from shop').toBe(true);
    expect(html.includes(`<link rel="stylesheet" href="${shopBase}modules/${CARD}/${CARD}.css"`), 'its stylesheet from shop').toBe(true);
    expect(html.includes(`${origin}${shopBase}`), 'an absolute address is never prefixed with the host\'s').toBe(false);
    const envelope = JSON.parse(/<script id="pageContent" type="application\/json">([\s\S]*?)<\/script>/.exec(html)[1]);
    expect(envelope.providers, 'the envelope\'s table: the sources past the host, key → base').toEqual({ [SHOP]: shopBase });
    expect(envelope.catalog[CARD].provider, 'the slice keeps the key').toBe(SHOP);
  });

  it('a page of the host alone carries no providers table', async () => {
    const res = await ssr.fetch(new Request('http://render:3000/'), { PROVIDERS: [{ publicBase: 'http://prov:4321/' }], PAGE });
    const envelope = JSON.parse(/<script id="pageContent" type="application\/json">([\s\S]*?)<\/script>/.exec(await res.text())[1]);
    expect('providers' in envelope).toBe(false);
  });

  it('renders the preview shell: per-request draft fetch, mark, 404/400 paths', async () => {
    // preview mode: per-request draft fetch from the content-private store
    previewServer = http.createServer((req, res) => {
      if (new URL(req.url, 'http://x').pathname === '/__mosetta__/content/pages/home/drafts/draft-four44.json') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(DRAFT));
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise((r) => previewServer.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${previewServer.address().port}/`;
    // preview content PROVIDER: ssr reads the draft via a handle keyed by the source;
    // without credentials the request is unsigned — the mock accepts it as-is
    const env = {
      PROVIDERS: [{ publicBase: 'http://prov:4321/' }],
      SITE: true,
      PREVIEW: true,
      COMPOSED: [],
      CONTENT_PROVIDER: { name: 't', store: 'content', intent: 'read', connector: { transport: 's3', endpoint: `${origin}__mosetta__/`, bucket: 'content' } },
    };

    const ok = await ssr.fetch(new Request('http://render:3000/?previewToken=home.draft-four44'), env);
    expect(ok.status).toBe(200);
    const html = await ok.text();
    expect(html.includes('window.__mosettaPreview=true'), 'preview mark before bootstrap').toBe(true);
    expect(html.includes('_ns_x_t_component_n_draftonly_v_1'), 'DRAFT doc rendered (fetched per request)').toBe(true);
    expect(html.includes('EventSource'), 'no livereload inside preview').toBe(false);

    expect((await ssr.fetch(new Request('http://render:3000/?previewToken=home.draft-nosuch'), env)).status, 'unknown draft → 404').toBe(404);
    expect((await ssr.fetch(new Request('http://render:3000/?previewToken=zzz'), env)).status, 'malformed token → 400').toBe(400);
    previewServer.close();
  });

  // THE SITE (ADR-0053): what the router used to answer is the site's now — the robots, the
  // sitemap, a stranger's 404, a deleted page's 410 — and a page of another root's engine is
  // handed back to the runner instead of rendered here
  it('the site answers robots, the sitemap, 404 and 410 itself, and hands a page of another engine over', async () => {
    // a sitemap names the pages the server renders
    const HOME = { id: 'home', reference: '_ns_renderfx_t_component_n_main_v_0_0_1', pattern: '/', ssr: true, meta: { date: '2026-10-01' }, children: [] };
    const SIDE = { id: 'side', reference: '_ns_other_t_component_n_root_v_1', pattern: '/side', children: [] };
    const docs = { 'pages/home/versions/1.json': HOME, 'pages/side/versions/1.json': SIDE };
    const keys = [`pages/published/${encodeURIComponent('/')}~home~1`, `pages/published/${encodeURIComponent('/side')}~side~1`, `pages/gone/${encodeURIComponent('/old/post')}`];
    const store = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://x');
      const key = url.pathname.replace(/^\/content\//, '');
      if (url.searchParams.has('prefix')) {
        const prefix = url.searchParams.get('prefix') ?? '';
        const Contents = keys.filter((k) => k.startsWith(prefix)).map((Key) => ({ Key, Size: 0, ETag: `"${Key}"` }));
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ Name: 'content', Prefix: prefix, IsTruncated: false, Contents }));
      }
      if (docs[key]) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(docs[key]));
      res.writeHead(404).end('NoSuchKey');
    });
    await new Promise((r) => store.listen(0, '127.0.0.1', r));
    const content = `http://127.0.0.1:${store.address().port}/`;
    const env = {
      PROVIDERS: [{ publicBase: 'http://prov:4321/' }],
      SITE: true,
      COMPOSED: [],
      SITE_ENGINE: '_ns_renderfx_t_ssr_n_main_v_0_0_1',
      CONTENT_PROVIDER: { name: 't', store: 'content', intent: 'read', connector: { transport: 's3', endpoint: content, bucket: 'content' } },
    };
    const site = (p, headers = {}) => ssr.fetch(new Request(`http://render:3000${p}`, { headers: { 'x-mosetta-public-origin': 'https://site.example', ...headers } }), env);
    try {
      const robots = await site('/robots.txt');
      expect(robots.status).toBe(200);
      expect(await robots.text()).toContain('Sitemap: https://site.example/sitemap.xml');
      const sitemap = await (await site('/sitemap.xml')).text();
      expect(sitemap, 'the live pages, under the public origin').toContain('<loc>https://site.example/</loc>');
      expect((await site('/nowhere')).status, 'a stranger is a 404').toBe(404);
      const gone = await site('/old/post');
      expect(gone.status, 'a page deleted while live is a 410').toBe(410);
      expect(await gone.text()).toContain('This page is gone');
      expect((await site('/')).status, 'a page of this site\'s engine renders here').toBe(200);
      const other = await site('/side');
      expect(other.status, 'a page of another root\'s engine is handed over').toBe(421);
      expect(other.headers.get('x-mosetta-site-engine')).toBe('_ns_other_t_ssr_n_root_v_1');
      expect((await site('/side', { 'x-mosetta-site-engine': '_ns_other_t_ssr_n_root_v_1' })).status, 'a request handed over already renders, whatever').toBe(200);
    } finally {
      store.close();
    }
  });

  // the site is named by its code and its set, not by the content (ADR-0053): a publish reaches
  // it as the generation the runner read for the request — the same one keeps what was read,
  // another drops it; the site never asks the marker itself while the runner vouches for one
  it('the site keeps what it read while the runner vouches for the same generation, and reads anew on another', async () => {
    const { default: isolate } = await importCode(`${dflt.jsCode}\n// a fresh isolate`);
    const page = (rev, title) => ({ id: 'home', reference: '_ns_renderfx_t_component_n_main_v_0_0_1', pattern: '/', meta: { title }, children: [] });
    const docs = { 'pages/home/versions/1.json': page(1, 'first-version'), 'pages/home/versions/2.json': page(2, 'second-version') };
    let keys = [`pages/published/${encodeURIComponent('/')}~home~1`];
    const asked = [];
    const store = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://x');
      const key = url.pathname.replace(/^\/content\//, '');
      if (url.searchParams.has('prefix')) {
        const prefix = url.searchParams.get('prefix') ?? '';
        asked.push(`list ${prefix}`);
        const Contents = keys.filter((k) => k.startsWith(prefix)).map((Key) => ({ Key, Size: 0, ETag: `"${Key}"` }));
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ Name: 'content', Prefix: prefix, IsTruncated: false, Contents }));
      }
      asked.push(key);
      if (docs[key]) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(docs[key]));
      res.writeHead(404).end('NoSuchKey');
    });
    await new Promise((r) => store.listen(0, '127.0.0.1', r));
    const env = {
      PROVIDERS: [{ publicBase: 'http://prov:4321/' }],
      SITE: true,
      COMPOSED: [],
      SITE_ENGINE: '_ns_renderfx_t_ssr_n_main_v_0_0_1',
      CONTENT_PROVIDER: { name: 't', store: 'content', intent: 'read', connector: { transport: 's3', endpoint: `http://127.0.0.1:${store.address().port}/`, bucket: 'content' } },
    };
    const home = async (generation) => (await isolate.fetch(new Request('http://render:3000/', { headers: { 'x-mosetta-content-generation': generation } }), env)).text();
    try {
      expect(await home('"g1"')).toContain('first-version');
      keys = [`pages/published/${encodeURIComponent('/')}~home~2`]; // published again
      asked.length = 0;
      expect(await home('"g1"'), 'the same generation: what was read').toContain('first-version');
      expect(asked, 'nothing asked of the store').toEqual([]);
      expect(await home('"g2"'), 'another generation: read anew').toContain('second-version');
      expect(asked, 'the new route table and the new revision').toEqual(expect.arrayContaining(['list pages/published/', 'pages/home/versions/2.json']));
      expect(asked.some((a) => a.includes('generation.json')), 'the marker is the runner\'s to read').toBe(false);
    } finally {
      store.close();
    }
  });

  it('lets a custom ssr grain override the default', async () => {
    // convention-with-override: a custom grain replaces the default
    const custom = await buildSsrModule(
      fileSystem,
      { file: path.join(here, 'fixtures', 'routerssr', 'main.app.tsx'), name: 'main', namespace: 'rssr', version: '0.0.1' },
      buildOpts,
    );
    expect(custom.custom, 'sibling <name>.ssr.tsx detected').toBe(true);
    expect(custom.jsCode.includes('X_CUSTOM_SSR'), 'the coder grain was built instead of the default').toBe(true);
    const { default: customSsr } = await importCode(custom.jsCode);
    const res = await customSsr.fetch(new Request('http://x/'), { PROVIDERS: [], PAGE });
    expect((await res.text()).startsWith('<!doctype html>'), 'custom grain renders through the same contract').toBe(true);
  });
});
