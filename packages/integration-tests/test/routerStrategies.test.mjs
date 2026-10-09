// The framework strategies in their domain packages. The default router
// composition (ServerActionStrategy + PageRenderStrategy) is exercised against a mock provider:
// RPC routes → sa-isolate verdicts, paths → verdicts on the page root's SSR MODULE with the page
// doc baked into data (cacheId keyed by the collection version), previewToken → the per-app
// preview isolate that fetches the draft per request. Plain node — everything is Web API.
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const routerPkg = path.resolve(here, '..', '..', 'router');

async function bundle(entry, aliasModuleJs, stdinContents) {
  const plugins = aliasModuleJs
    ? [{
        name: 'coder-module',
        setup(b) {
          b.onResolve({ filter: /^\.\/module\.js$/ }, () => ({ path: aliasModuleJs }));
        },
      }]
    : [];
  const result = await esbuild.build({
    ...(stdinContents
      ? { stdin: { contents: stdinContents, resolveDir: here, sourcefile: 'glue.js', loader: 'js' } }
      : { entryPoints: [entry] }),
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    write: false,
    plugins,
    logLevel: 'silent',
    tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
  });
  return result.outputFiles[0].text;
}

function importCode(code) {
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

describe('router strategies (domain packages)', () => {
  // --- mock provider: pages collection (version-probed) + a draft revision on the content channel
  const HOME = {
    id: 'home',
    reference: '_ns_app_t_component_n_main_v_0_0_1',
    pattern: '/',
    children: [],
  };
  // a draft with WORDS on it (settings, translations): the preview verdict carries its composition alone
  const DRAFT_PLAIN = {
    id: 'home',
    reference: '_ns_app_t_component_n_main_v_0_0_1',
    pattern: '/',
    seq: 1,
    settings: { versions: { shared: { react: { singleton: true } } }, tone: 'warm' },
    children: [{ id: 'n1', reference: '_ns_x_t_component_n_h_v_1', children: [], settings: { text: 'an article' }, i18n: { ru: { text: 'статья' } } }],
  };
  // an effective-ssr draft: preview rides the SAME ssr flow — closure siblings composed in
  const DRAFT_SSR = { id: 'home', reference: '_ns_app_t_component_n_main_v_0_0_1', pattern: '/', ssr: true, seq: 1, children: [{ id: 'n1', reference: '_ns_x_t_component_n_hero_v_1', children: [] }] };
  const SSR_REF = { store: 'provider-private', path: 'modules/_ns_app_t_ssr_n_main_v_0_0_1/_ns_app_t_ssr_n_main_v_0_0_1.js' };
  // an effective-ssr page (epic stage 2): ssr:true on the root; one branch opted out, one lazy
  const APP = '_ns_app_t_component_n_main_v_0_0_1';
  const HERO = '_ns_x_t_component_n_hero_v_1';
  const REACT = '_ns_package_t_package_n_react_v_19_2_0';
  const JSXR = '_ns_package_t_package_n_react_jsx-runtime_v_19_2_0';
  // an ORDINARY package dependency: the closure carries these, unlike the react family the ssr
  // runtime provides itself
  const DEP = '_ns_package_t_package_n_zod_v_3_0_0';
  const SSRPAGE = {
    id: 'srv',
    reference: APP,
    pattern: '/srv',
    ssr: true,
    children: [
      { id: 'n1', reference: HERO, children: [] },
      { id: 'n2', reference: '_ns_x_t_component_n_optout_v_1', ssr: false, children: [] },
      { id: 'n3', reference: '_ns_x_t_component_n_lz_v_1', lazy: true, children: [] },
    ],
  };
  // the dependency-graph manifest the strategy closes over (zod is a dep-of-dep via hero, and the
  // react family rides along the way it does in a real build — to be filtered out of the isolate)
  const GRAPH = { [APP]: [REACT], [HERO]: [JSXR, DEP], [JSXR]: [REACT], [REACT]: [], [DEP]: [] };
  // The provider serves a LISTING of published entries (the key carries the route) and
  // revision documents under immutable keys — the collection aggregate and version counter are gone
  // a FRAME: a prefab of the project (namespace `app`) with an outlet, and a post that embeds it live
  const OUTLET = '_ns_mosetta-ui_t_component_n_outlet_v_0_0_1';
  const FRAME = {
    root: { id: 'frame', reference: APP, children: [{ id: 'hdr', reference: HERO, children: [] }, { id: 'out', reference: OUTLET, children: [] }] },
  };
  const POST = {
    id: 'post', reference: APP, pattern: '/post/first', meta: { title: 'The post', date: '2026-09-01', description: 'about posts' },
    children: [{ id: 'n1', reference: '_ns_app_t_prefab_n_frame_v_live', children: [{ id: 'n2', reference: HERO, children: [] }] }],
  };
  // an article list: its entries are filled by the strategy from the route table and the metas
  const LIST = '_ns_mosetta-blog_t_component_n_articleList_v_0_0_1';
  const INDEX = { id: 'index', reference: APP, pattern: '/post', children: [{ id: 'l', reference: LIST, children: [], settings: { prefix: '/post', limit: 10 } }] };
  // a page served in every language of the project: the words are its own business (a provider
  // block reads route.lang) — the strategy only strips the language from the address
  const LOC = {
    id: 'loc', reference: APP, pattern: '/loc',
    children: [{ id: 't1', reference: HERO, settings: { text: { $ref: 'i18n/t1' } }, children: [] }],
  };
  const LANGUAGES = { languages: ['en', 'ru'], defaultLanguage: 'en' };
  // a page deleted while live: its route answers 410
  const GONE = ['/old/post'];
  const state = { gone: GONE, pages: [
    { name: 'home', rev: 1, doc: HOME }, { name: 'srv', rev: 1, doc: SSRPAGE },
    { name: 'post', rev: 1, doc: POST }, { name: 'index', rev: 1, doc: INDEX },
    { name: 'loc', rev: 1, doc: LOC },
  ] };
  const keyOf = (p) => `${encodeURIComponent(p.doc.pattern)}~${p.name}~${p.rev}`;

  function startProvider(overrides = state) {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://x');
      const p = url.pathname;
      // S3 form of the content store: the strategy takes the content provider
      // from the projection — publication markers via listing, documents (and drafts) by source keys
      const version = /^\/__mosetta_s3__\/content\/pages\/([a-z][A-Za-z0-9]*)\/versions\/([1-9][0-9]*)\.json$/.exec(p);
      const draftKey = /^\/__mosetta_s3__\/content\/pages\/([a-z][A-Za-z0-9]*)\/drafts\/([a-z0-9-]+)\.json$/.exec(p);
      if (p === '/__mosetta_s3__/content/' || (p.startsWith('/__mosetta_s3__/content/') && url.searchParams.has('prefix'))) {
        const prefix = url.searchParams.get('prefix') ?? '';
        const contents = [...overrides.pages.map((x) => `pages/published/${keyOf(x)}`), ...(overrides.gone ?? []).map((g) => `pages/gone/${encodeURIComponent(g)}`)]
          .filter((key) => key.startsWith(prefix))
          .map((key) => ({ Key: key, Size: 0, ETag: `"${key}"` }));
        res.writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ Name: 'content', Prefix: prefix, IsTruncated: false, Contents: contents }));
      } else if (p === '/__mosetta_s3__/content/roots.json') {
        if (!overrides.roots) return res.writeHead(404).end('NoSuchKey');
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(overrides.roots));
      } else if (p === '/__mosetta_s3__/content/config.json') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ namespace: 'app', ...LANGUAGES }));
      } else if (p === '/__mosetta_s3__/content/prefabs/frame/prefab.json') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ live: 2, versions: { 1: 'archived', 2: 'published' } }));
      } else if (p === '/__mosetta_s3__/content/prefabs/frame/versions/2.json') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(FRAME));
      } else if (version) {
        const hit = overrides.pages.find((x) => x.name === version[1] && String(x.rev) === version[2])?.doc;
        if (!hit) return res.writeHead(404).end('NoSuchKey');
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(hit));
      } else if (draftKey) {
        const drafts = { 'home/draft-plain1': DRAFT_PLAIN, 'home/draft-server': DRAFT_SSR };
        const hit = drafts[`${draftKey[1]}/${draftKey[2]}`];
        if (!hit) return res.writeHead(404).end('NoSuchKey');
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(hit));
      } else if (p === '/modules.json') { // unified catalog: the graph rides as descriptor edges
        const entities = Object.entries(GRAPH).map(([id, dependencies]) => ({ id, dependencies }));
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(entities));
      } else {
        res.writeHead(404).end('nope');
      }
    });
    return new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        resolve({ server, origin: `http://127.0.0.1:${server.address().port}/` });
      });
    });
  }

  let provider = null;
  let ENV = null;
  let parseWireVerdict = null;
  let glue = null;
  let previewVerdict = null; // shared between the preview phase and the effective-ssr-draft phase

  async function route(pathAndQuery, env = ENV) {
    const res = await glue.fetch(new Request(`http://render:3000${pathAndQuery}`), env);
    expect(res.status, `verdict expected for ${pathAndQuery}`).toBe(200);
    return res.json();
  }

  beforeAll(async () => {
    provider = await startProvider();
    ENV = { PROVIDER_ORIGIN: provider.origin };

    // --- runner-side core (schema + universal glue), then compose glue + default-router fixture
    const core = await importCode(await bundle(path.join(routerPkg, 'src', 'core', 'core.ts')));
    parseWireVerdict = core.parseWireVerdict;
    glue = (await importCode(await bundle(
      null,
      path.join(here, 'fixtures', 'routerstrategies', 'modules', 'router', 'router.router.ts'),
      core.UNIVERSAL_GLUE_SOURCE,
    ))).default;
  }, 120_000);

  afterAll(() => {
    provider?.server.close();
  });

  it('routes an RPC route to the sa-isolate verdict (beats the page catch-all by orderIndex)', async () => {
    const verdict = parseWireVerdict(await route('/api/server-action/_ns_shop_t_server_n_cart_v_1/act'));
    expect(verdict.isolate.cacheId).toBe('sa:_ns_shop_t_server_n_cart_v_1');
    expect(verdict.isolate.modules,
      'store-qualified ref under the reserved entry — glue is universal, the runner owns it').toEqual(
      { 'module.js': { store: 'provider-private', path: 'modules/_ns_shop_t_server_n_cart_v_1/_ns_shop_t_server_n_cart_v_1.js' } },
    );
    expect(verdict.isolate.data.PROVIDER_ORIGIN).toBe(provider.origin);
    expect(!('PAGE' in verdict.isolate.data), 'server actions carry no page doc').toBeTruthy();
  });

  it('answers a malformed RPC route with a 400 respond-verdict', async () => {
    const verdict = parseWireVerdict(await route('/api/server-action/only-id'));
    expect(verdict.respond.status).toBe(400);
    expect(verdict.respond.body.includes('BAD_SERVER_ACTION_ROUTE')).toBeTruthy();
  });

  // THE SITE (ADR-0052): a live page is answered with the SITE's isolate — one per engine and set;
  // the router reads no document (the isolate does), only the roots the publishes keep
  const SITE_ID_RE = /^site:_ns_app_t_ssr_n_main_v_0_0_1:[a-z0-9]+$/;
  const ROOTS = {
    v: 1,
    pages: { home: { root: APP, refs: [] }, post: { root: APP, refs: [] }, index: { root: APP, refs: [] }, loc: { root: APP, refs: [] } },
    prefabs: { frame: { refs: [HERO, OUTLET] } },
  };

  it('routes a live page to the SITE: the engine by the page\'s root, the content store, no document', async () => {
    state.roots = ROOTS;
    const verdict = parseWireVerdict(await route('/'));
    expect(verdict.isolate.cacheId, 'the site\'s isolate, named by its engine and set').toMatch(SITE_ID_RE);
    expect(verdict.isolate.modules['module.js'], 'the engine: the page root\'s ssr module').toEqual(SSR_REF);
    expect(verdict.isolate.data.SITE, 'the isolate reads the site itself').toBe(true);
    expect('PAGE' in verdict.isolate.data, 'no document rides in the verdict').toBe(false);
    expect(verdict.isolate.data.CONTENT_PROVIDER?.store, 'the content store it reads (the runner grants it published-only)').toBe('content');
    expect(verdict.isolate.data.PROVIDERS[0].publicBase, 'srcs load from the PUBLIC store base').toBe(provider.origin);
    expect(Array.isArray(verdict.isolate.data.PROVIDERS[0].modules), 'the catalog snapshot ships in the verdict').toBeTruthy();
  });

  it('one site for every page of the engine: the map is the closure of the roots, whatever page was asked', async () => {
    state.roots = ROOTS;
    const home = parseWireVerdict(await route('/'));
    const post = parseWireVerdict(await route('/post/first'));
    expect(post.isolate.cacheId, 'the same isolate serves both pages').toBe(home.isolate.cacheId);
    const mods = home.isolate.modules;
    expect(mods[`${HERO}.js`], 'a block of a published prefab is in the map').toEqual({ store: 'provider-public', path: `modules/${HERO}/${HERO}.js` });
    expect(mods[`${DEP}.js`], 'with its dependencies').toBeTruthy();
    expect(mods[`${APP}.js`], 'and the root itself').toBeTruthy();
    expect(mods[`${OUTLET}.js`], 'a module the catalog does not hold is not composed (the page learns it by recomposition)').toBeUndefined();
    expect(mods[`${REACT}.js`] || mods[`${JSXR}.js`], 'what the runtime substitutes is not composed').toBeFalsy();
  });

  it('serves one page in every language: the prefix is stripped for matching, an unknown prefix is a 404', async () => {
    state.roots = ROOTS;
    const ru = parseWireVerdict(await route('/ru/loc'));
    expect(ru.isolate.cacheId).toMatch(SITE_ID_RE);
    expect(parseWireVerdict(await route('/loc')).isolate.cacheId, 'one site, every language').toBe(ru.isolate.cacheId);
    const verdict = parseWireVerdict(await route('/de/loc'));
    expect(verdict.respond.status).toBe(404);
  });

  it('a page the roots do not know: its document is read, its closure joins the site\'s set', async () => {
    state.roots = ROOTS; // srv is not in it
    const verdict = parseWireVerdict(await route('/srv'));
    const mods = verdict.isolate.modules;
    expect(mods['module.js'], 'entry is still the ssr module').toEqual(SSR_REF);
    expect(mods[`${HERO}.js`], 'tree module → modules/ sibling').toEqual(
      { store: 'provider-public', path: `modules/${HERO}/${HERO}.js` },
    );
    expect(mods[`${DEP}.js`], 'dep-of-dep → flat modules/ sibling (all entities under modules/)').toEqual(
      { store: 'provider-public', path: `modules/${DEP}/${DEP}.js` },
    );
    expect(mods[`${APP}.js`], 'the app module is in the closure').toBeTruthy();
    // the react family is what the ssr RUNTIME provides — every client artifact links against its
    // namespaces, so composing a browser build of react next to them is weight for nothing
    expect(mods[`${REACT}.js`] || mods[`${JSXR}.js`],
      'what the runtime substitutes is not composed at all').toBeFalsy();
    expect(!Object.keys(mods).some((k) => k.includes('optout') || k.includes('_n_lz_')),
      'ssr:false and lazy branches are pruned from the closure').toBeTruthy();
  });

  // a publish that changes what the site uses is a new set — hence a new isolate; one that does
  // not leaves the isolate as it was (the content generation in its name is the runner's business)
  it('the site\'s name follows its set: a new block in the roots is a new isolate, a new revision alone is not', async () => {
    state.roots = ROOTS;
    const before = parseWireVerdict(await route('/')).isolate.cacheId;
    const NEXT = { ...HOME, children: [{ id: 'n1', reference: HERO, children: [] }] };
    state.pages = [{ name: 'home', rev: 2, doc: NEXT }, ...state.pages.slice(1)];
    expect(parseWireVerdict(await route('/')).isolate.cacheId, 'the same set — the same site').toBe(before);
    state.roots = { ...ROOTS, pages: { ...ROOTS.pages, home: { root: APP, refs: [DEP] } }, prefabs: {} };
    const after = parseWireVerdict(await route('/')).isolate.cacheId;
    expect(after, 'another set — another isolate').not.toBe(before);
    expect(after).toMatch(SITE_ID_RE);
  });

  // previewToken → the SAME ssr flow, isolate keyed by the CLOSURE HASH (not the rev);
  // NO doc in data (drafts mutate under their rev — the isolate refetches per request)
  it('routes previewToken through the same ssr flow; unknown draft → 404, hostile token → 400', async () => {
    previewVerdict = parseWireVerdict(await route('/?previewToken=home.draft-plain1'));
    expect(previewVerdict.isolate.cacheId.startsWith('shell:preview:_ns_app_t_ssr_n_main_v_0_0_1:'),
      'preview isolate keyed by ssr-id + closure hash').toBeTruthy();
    expect(previewVerdict.isolate.modules['module.js']).toEqual(SSR_REF);
    expect(Object.keys(previewVerdict.isolate.modules).length,
      'no root ssr:true in the draft → single-entry map (shell preview, as before)').toBe(1);
    expect(previewVerdict.isolate.data.PREVIEW, 'explicit preview mode').toBe(true);
    expect(previewVerdict.isolate.data.PAGE,
      'the COMPOSITION rides for linking — references and flags, the root\'s versions, none of the draft\'s words (a dynamic worker\'s env is bounded)')
      .toEqual({
        id: 'home',
        reference: '_ns_app_t_component_n_main_v_0_0_1',
        settings: { versions: { shared: { react: { singleton: true } } } },
        children: [{ id: 'n1', reference: '_ns_x_t_component_n_h_v_1', children: [] }],
      });
    expect(previewVerdict.isolate.data.CONTENT_PROVIDER?.store,
      'the ssr isolate gets the projection\'s content PROVIDER (re-reads the draft via a signed handle)').toBe('content');
    expect(previewVerdict.isolate.data.CONTENT_PROVIDER?.connector?.endpoint,
      'the connector points at the source\'s S3 entry').toBe(`${provider.origin}__mosetta_s3__/`);
    const missing = parseWireVerdict(await route('/?previewToken=home.draft-nosuch'));
    expect(missing.respond.status, 'unknown draft → 404 respond-verdict').toBe(404);
    const bad = parseWireVerdict(await route('/?previewToken=..%2Fevil'));
    expect(bad.respond.status).toBe(400);
  });

  // an EFFECTIVE-SSR draft: the preview verdict carries the closure — WYSIWYG with live
  it('carries closure siblings in the preview verdict for an effective-ssr draft', async () => {
    const ssrVerdict = parseWireVerdict(await route('/?previewToken=home.draft-server'));
    const mods = ssrVerdict.isolate.modules;
    expect(mods[`${HERO}.js`], 'draft closure sibling composed').toEqual(
      { store: 'provider-public', path: `modules/${HERO}/${HERO}.js` },
    );
    expect(mods[`${DEP}.js`] && mods[`${APP}.js`], 'deps-of-deps in the preview closure too').toBeTruthy();
    expect(mods[`${JSXR}.js`], 'and the substituted react family is left out here too').toBeFalsy();
    expect(ssrVerdict.isolate.data.PAGE.id, 'composition doc rides for preview linking').toBe('home');
    expect(ssrVerdict.isolate.data.PREVIEW, 'preview mode explicit').toBe(true);
    expect(ssrVerdict.isolate.cacheId,
      'different composition → different isolate (insertion recomposes; settings edits reuse)')
      .not.toBe(previewVerdict.isolate.cacheId);
  });

  // a PREFAB previews as a page whose root is its own: the token names it behind `prefab.`
  it('previews a prefab\'s revision as a page rooted at the prefab\'s root', async () => {
    const verdict = parseWireVerdict(await route('/?previewToken=prefab.frame.r2'));
    expect(verdict.isolate.data.PREVIEW).toBe(true);
    expect(verdict.isolate.data.PAGE.id, 'the prefab\'s root is the page').toBe('frame');
    expect(verdict.isolate.data.PAGE.children.map((c) => c.id)).toEqual(['hdr', 'out']);
    expect(parseWireVerdict(await route('/?previewToken=prefab.frame.r9')).respond.status, 'no such revision').toBe(404);
  });

  // an explicit PROVIDER PROJECTION overrides the single-origin derivation:
  // each store carries an independent connector — code from a CDN, content from another host
  it('lets an explicit provider projection override the single-origin derivation', async () => {
    const verdict = parseWireVerdict(await route('/', {
      PROVIDERS: [
        { name: 'cdn', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'http://cdn.example/' } },
        { name: 'content', store: 'content', intent: 'read', connector: { transport: 's3', endpoint: `${provider.origin}__mosetta_s3__/`, bucket: 'content' } },
      ],
    }));
    expect(verdict.isolate.data.PROVIDERS[0].publicBase,
      'shell srcs base is public-code from the explicit projection (content meanwhile matches from another host)')
      .toBe('http://cdn.example/');
  });

  it('a route deleted while live answers 410, in every language; any other stranger stays a 404', async () => {
    for (const path of ['/old/post', '/ru/old/post']) {
      const verdict = parseWireVerdict(await route(path));
      expect(verdict.respond.status, path).toBe(410);
      expect(verdict.respond.body).toContain('noindex');
    }
    expect(parseWireVerdict(await route('/old/other')).respond.status).toBe(404);
  });

  it('serves the sitemap: concrete server-rendered pages, every language, under the public origin', async () => {
    const res = await glue.fetch(new Request('http://render:3000/sitemap.xml', { headers: { 'x-mosetta-public-origin': 'https://www.acme.com' } }), ENV);
    const verdict = parseWireVerdict(await res.json());
    expect(verdict.respond.headers['content-type']).toContain('application/xml');
    const xml = verdict.respond.body;
    expect(xml, 'the ssr page').toContain('<loc>https://www.acme.com/srv</loc>');
    expect(xml, 'in russian too').toContain('<loc>https://www.acme.com/ru/srv</loc>');
    expect(xml, 'a client-rendered page is no content').not.toContain('https://www.acme.com/post/first');
    expect(xml, 'never a layout').not.toContain('_layouts');
    const robots = parseWireVerdict(await route('/robots.txt'));
    expect(robots.respond.body).toContain('Sitemap: http://render:3000/sitemap.xml');
  });

  it('answers with the router module\'s own 404 respond-verdict when no page matches', async () => {
    const empty = await startProvider({ pages: [] });
    const verdict = parseWireVerdict(await route('/anything', { PROVIDER_ORIGIN: empty.origin }));
    expect(verdict.respond.status).toBe(404);
    empty.server.close();
  });

  // (the shell RENDERING itself — now the ssr module's job — is exercised in ssrShell.mjs on
  // real CLI-built artifacts; here we only pin the strategies' verdicts)
});
