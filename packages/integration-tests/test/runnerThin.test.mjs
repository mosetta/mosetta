// THE THIN RUNNER. RenderWorker knows no routing — it maps the request to the
// app's stores, keeps the router isolate fresh (version-probe epoch), validates every verdict and
// executes it: respond → passthrough, isolate → fetch store-refs + compose with the embedded
// universal glue. Run in plain node with a fake Worker Loader that emulates glue semantics
// (import module.js → module.fetch); the REAL workerd path is covered by serverActionE2E/workbenchE2E.
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeWorkerLoader as fakeLoader } from './fakeWorkerLoader.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const importCode = (code) =>
  import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);

// mock provider: the private aggregate (epoch), the CANONICAL router at the well-known
// provider-private alias (no config.json → default policy), a private echo module
const state = {
  version: '1',
  catalog: '1', // the public catalog's generation — browser-only modules live only there
  config: null, // content-private/config.json — runtime data; null → 404 → default policy
  generation: null, // content's generation marker; null → 404 → no verdict is kept
  router: `export default {
    async fetch(request, env) {
      const url = new URL(request.url);
      const json = (v) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
      if (url.pathname === '/r') return json({ v: 1, respond: { status: 418, headers: { 'x-router': 'yes' }, body: 'teapot-v1' } });
      if (url.pathname === '/forever') return json({ v: 1, respond: { status: 200, headers: { 'cache-control': 'public, max-age=31536000, immutable' }, body: 'kept' } });
      if (url.pathname === '/veil') return json({ v: 1, respond: { status: 200, body: 'router-saw-body:' + (await request.text()) } });
      if (url.pathname === '/iso') return json({ v: 1, isolate: { cacheId: 'echo', modules: { 'module.js': { store: 'provider-private', path: 'echo.js' } }, data: { TAG: 'hello' } } });
      // a LIVE page render: the shell strategy's cacheId shape — the runner may cache it by revision
      if (url.pathname === '/page') return json({ v: 1, isolate: { cacheId: 'shell:home:' + (url.searchParams.get('rev') ?? '1'), modules: { 'module.js': { store: 'provider-private', path: 'echo.js' } }, data: { TAG: 'r' + (url.searchParams.get('rev') ?? '1') } } });
      if (url.pathname === '/preview') return json({ v: 1, isolate: { cacheId: 'shell:preview', modules: { 'module.js': { store: 'provider-private', path: 'echo.js' } }, data: { TAG: 'draft' } } });
      if (url.pathname === '/missing') return json({ v: 1, isolate: { cacheId: 'gone', modules: { 'module.js': { store: 'provider-private', path: 'nope.js' } } } });
      // the providers the router SEES go on into a target's data — an action writes, a render reads
      if (url.pathname === '/action') return json({ v: 1, isolate: { cacheId: 'sa:probe', modules: { 'module.js': { store: 'provider-private', path: 'probe.js' } }, data: { PROVIDERS: env.PROVIDERS } } });
      if (url.pathname === '/render') return json({ v: 1, isolate: { cacheId: 'shell:probe:1', modules: { 'module.js': { store: 'provider-private', path: 'probe.js' } }, data: { PROVIDERS: env.PROVIDERS } } });
      if (url.pathname === '/headers') return json({ v: 1, isolate: { cacheId: 'headers', modules: { 'module.js': { store: 'provider-private', path: 'headers.js' } }, data: { ROUTER_SAW_COOKIE: request.headers.get('cookie') } } });
      // a page's document in the verdict's data: it reaches the isolate as env.PAGE, but not through env
      if (url.pathname === '/doc') return json({ v: 1, isolate: { cacheId: 'shell:doc:1', modules: { 'module.js': { store: 'provider-private', path: 'doc.js' } }, data: { TAG: 'with-doc', PAGE: { id: 'home', reference: '_ns_x_t_component_n_h_v_1', children: [], settings: { text: 'many words' } } } } });
      // a verdict that names the page's own module itself is refused
      if (url.pathname === '/doc-clash') return json({ v: 1, isolate: { cacheId: 'shell:clash:1', modules: { 'module.js': { store: 'provider-private', path: 'doc.js' }, 'page.js': { store: 'provider-private', path: 'doc.js' } }, data: {} } });
      // THE SITE (ADR-0052): one isolate for the project's pages, the content store named for it
      if (url.pathname === '/site') return json({ v: 1, isolate: { cacheId: 'site:_ns_x_t_ssr_n_main_v_1:abc', modules: { 'module.js': { store: 'provider-private', path: 'site.js' } }, data: { SITE: true, CONTENT_PROVIDER: (env.PROVIDERS ?? []).find((p) => p.store === 'content') ?? null } } });
      if (url.pathname === '/badv') return json({ nonsense: true });
      if (url.pathname === '/boom') throw new Error('router exploded');
      return json({ v: 1, respond: { status: 404, body: 'none' } });
    },
  };`,
  // a target isolate probing the store it was granted: may it write, may it read
  probe: `export default {
    async fetch(request, env) {
      const cap = (env.PROVIDERS ?? []).find((p) => p.connector && p.connector.transport === 'capability');
      const stub = cap && env[cap.connector.binding];
      let write = 'no stub';
      if (stub) {
        try { write = 'status ' + (await stub.put('pages/probe.json', '{}')).status; } catch (e) { write = 'refused: ' + e.message; }
      }
      const read = stub ? (await stub.get('config.json')).status : 'no stub';
      return new Response(JSON.stringify({ intent: cap && cap.intent, write, read }));
    },
  };`,
  // what a target isolate is handed of the request's headers
  headers: `export default {
    async fetch(request, env) {
      // and an answer that tries to set the platform's session cookie beside one of its own
      const headers = new Headers();
      headers.append('set-cookie', 'mosetta-session=forged; Domain=mosetta.org; Path=/');
      headers.append('set-cookie', 'theme=dark; Path=/');
      return new Response(JSON.stringify({ routerSawCookie: env.ROUTER_SAW_COOKIE, cookie: request.headers.get('cookie'), identity: request.headers.get('x-test-identity') }), { headers });
    },
  };`,
  echo: `export default {
    async fetch(request, env) {
      return new Response('echo:' + env.TAG + ':' + (await request.text()));
    },
  };`,
  // a site lacking a module for its page: asked BY REFERENCE, used once composed in; it also
  // reports what it was given — its map, its generation, whether a draft is readable
  site: `export default {
    async fetch(request, env) {
      const EXTRA = '_ns_x_t_component_n_extra_v_1';
      const composed = env.COMPOSED ?? [];
      const replayed = request.headers.has('x-mosetta-recomposed');
      if (!composed.includes(EXTRA) && !replayed) {
        return new Response(JSON.stringify({ ids: [EXTRA] }), { status: 409, headers: { 'x-mosetta-recompose-refs': '1' } });
      }
      const extra = composed.includes(EXTRA) ? (await import('./' + EXTRA + '.js')).default : null;
      const cap = env.CONTENT_PROVIDER && env.CONTENT_PROVIDER.connector && env[env.CONTENT_PROVIDER.connector.binding];
      let draft = 'no stub';
      if (cap) {
        try { draft = 'status ' + (await cap.get('pages/home/drafts/d.json')).status; } catch (e) { draft = 'refused: ' + e.message; }
      }
      return new Response(JSON.stringify({ composed: composed.includes(EXTRA), extra, generation: env.CONTENT_GENERATION ?? null, draft, replayed }));
    },
  };`,
  // what a page isolate sees of its document
  doc: `export default {
    async fetch(request, env) {
      return new Response(JSON.stringify({ tag: env.TAG, page: env.PAGE ?? null }), { headers: { 'content-type': 'application/json' } });
    },
  };`,
};

describe('thin runner', () => {
  let server = null;
  let origin = '';
  let loader = null;
  let worker = null;
  let RenderWorker = null;

  const call = (pathOrUrl, init) => worker.fetch(new Request(`http://render:3000${pathOrUrl}`, init));

  beforeAll(async () => {
    // bundle the real RenderWorker (pulls @mosetta/router/core: schema + glue + stores)
    const bundled = await esbuild.build({
      entryPoints: [path.resolve(here, '..', '..', 'server', 'src', 'RenderWorker.ts')],
      bundle: true, format: 'esm', platform: 'neutral', target: 'es2022', write: false, logLevel: 'silent',
    });
    ({ RenderWorker } = await importCode(bundled.outputFiles[0].text));

    server = http.createServer((req, res) => {
      const p = new URL(req.url, 'http://x').pathname;
      // config.json — an object of the content store: the runner reads it in S3 form
      if (p === '/__mosetta_s3__/content/config.json') {
        if (state.config) return res.writeHead(200).end(JSON.stringify(state.config));
        return res.writeHead(404).end('no app config');
      }
      if (p === '/__mosetta_s3__/content/generation.json') {
        if (!state.generation) return res.writeHead(404).end('no marker');
        const etag = `"g-${state.generation}"`;
        if (req.headers['if-none-match'] === etag) return res.writeHead(304, { ETag: etag }).end();
        return res.writeHead(200, { ETag: etag }).end('{}');
      }
      if (p === '/private/modules.json') {
        // the private aggregate = the provider GENERATION: its ETag is the runner's
        // freshness epoch (previously the epoch was the pages-collection version — publishing and
        // rebuilding hit the same key)
        const etag = `"gen-${state.version}"`;
        if (req.headers['if-none-match'] === etag) return res.writeHead(304, { ETag: etag }).end();
        return res.writeHead(200, { ETag: etag }).end(JSON.stringify([]));
      }
      if (p === '/modules.json') {
        // the public catalog: the entities a page ships in its envelope, with their integrities
        const etag = `"cat-${state.catalog}"`;
        if (req.headers['if-none-match'] === etag) return res.writeHead(304, { ETag: etag }).end();
        return res.writeHead(200, { ETag: etag }).end(JSON.stringify([]));
      }
      if (p === '/private/defaultRouter.js') return res.writeHead(200).end(state.router);
      if (p === '/private/modules/_ns_x_t_router_n_alt_v_1/_ns_x_t_router_n_alt_v_1.js') return res.writeHead(200).end(state.altRouter ?? '');
      if (p === '/private/echo.js') return res.writeHead(200).end(state.echo);
      if (p === '/private/doc.js') return res.writeHead(200).end(state.doc);
      if (p === '/private/site.js') return res.writeHead(200).end(state.site);
      // a module of the PUBLIC catalog a site may ask for by reference
      if (p === '/modules/_ns_x_t_component_n_extra_v_1/_ns_x_t_component_n_extra_v_1.js') return res.writeHead(200).end("export default 'extra-code';");
      if (p === '/private/probe.js') return res.writeHead(200).end(state.probe);
      if (p === '/private/headers.js') return res.writeHead(200).end(state.headers);
      if (p === '/__mosetta_s3__/content/pages/probe.json' && req.method === 'PUT') return res.writeHead(200).end();
      res.writeHead(404).end('nope');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://127.0.0.1:${server.address().port}/`;

    loader = fakeLoader();
    worker = new RenderWorker(loader, origin);
  }, 120_000);

  afterAll(() => {
    server?.close();
  });

  it('answers ping with 204 from the runner itself, no router involved', async () => {
    expect((await call('/__mosetta_ping__')).status).toBe(204);
  });

  it('passes a respond verdict through (status + headers + body)', async () => {
    const res = await call('/r');
    expect(res.status).toBe(418);
    expect(res.headers.get('x-router')).toBe('yes');
    expect(await res.text()).toBe('teapot-v1');
  });

  it('sends the router a bodyless request; body + data reach the target isolate', async () => {
    const veiled = await call('/veil', { method: 'POST', body: 'SECRET' });
    expect(await veiled.text(), 'router got NO body').toBe('router-saw-body:');
    const res = await call('/iso', { method: 'POST', body: 'B' });
    expect(await res.text(), 'target isolate: original body + verdict data as env').toBe('echo:hello:B');
  });

  it('the page\'s document reaches the isolate as env.PAGE through a module beside the code, never through env', async () => {
    const res = await call('/doc');
    expect(res.status).toBe(200);
    const seen = await res.json();
    expect(seen.tag, 'the rest of the data rides in env as before').toBe('with-doc');
    expect(seen.page, 'the document, whole, as the entry reads it').toEqual({ id: 'home', reference: '_ns_x_t_component_n_h_v_1', children: [], settings: { text: 'many words' } });
    const name = [...loader.envs.keys()].find((k) => k.includes('shell:doc:1'));
    expect(name, 'the isolate was composed').toBeTruthy();
    expect('PAGE' in loader.envs.get(name), 'env is bounded (1 MiB): the document is not in it').toBe(false);
    const clash = await call('/doc-clash');
    expect(clash.status, 'a verdict naming page.js itself is refused').toBe(502);
  });

  it('answers 404 ARTIFACT_NOT_FOUND for a missing artifact', async () => {
    // the runner answers "can't serve" itself
    const res = await call('/missing');
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe('ARTIFACT_NOT_FOUND');
  });

  it('maps an invalid verdict or router crash to 502 (never a runner crash)', async () => {
    expect((await call('/badv')).status, 'schema-invalid verdict → 502').toBe(502);
    expect((await call('/boom')).status, 'router crash (glue 500) → 502').toBe(502);
  });

  it('re-fetches the router on a new epoch (aggregate ETag)', async () => {
    // epoch: a provider rebuild (new aggregate → new ETag) re-fetches the router
    state.version = '2';
    state.router = state.router.replace('teapot-v1', 'teapot-v2');
    const res = await call('/r');
    expect(await res.text(), 'new epoch → the new router code is live').toBe('teapot-v2');
    expect(
      loader.log.some((n) => n.startsWith('router:') && n.includes('gen-2')),
      'the router isolate name is qualified by the epoch (private aggregate ETag)',
    ).toBe(true);
  });

  it('flips the active router via config.json and falls back when it is absent', async () => {
    // config.json: runtime data flips the ACTIVE router to a non-canonical facet
    state.version = '3';
    state.config = { router: '_ns_x_t_router_n_alt_v_1' };
    state.altRouter = `export default {
      async fetch() {
        return new Response(JSON.stringify({ v: 1, respond: { status: 200, body: 'alt-router' } }),
          { status: 200, headers: { 'content-type': 'application/json' } });
      },
    };`;
    expect(await (await call('/r')).text(), 'config ref selects the non-canonical router').toBe('alt-router');
    // config removed → back to the canonical default on the next epoch
    state.version = '4';
    state.config = null;
    expect((await call('/r')).status, 'no config → canonical default policy again').toBe(418);
  });

  it('treats the provider header as a selector against the registry; foreign bucket → 403', async () => {
    // the header is a SELECTOR against the runner's registry: a registered bucket is served,
    // an unknown one is refused — keys live in the runner's config, never in requests
    const known = await worker.fetch(new Request('http://render:3000/iso', {
      method: 'POST',
      body: 'x',
      headers: { 'x-mosetta-provider': origin },
    }));
    expect((await known.text()).startsWith('echo:'), 'registered bucket in the header → served').toBe(true);
    const foreign = await worker.fetch(new Request('http://render:3000/iso', {
      headers: { 'x-mosetta-provider': 'http://evil.example/' },
    }));
    expect(foreign.status, 'unregistered bucket → refused (no fetch, no execution)').toBe(403);
  });

  it('caches a live page render under its revision; previews, POSTs and a new revision miss', async () => {
    // an in-memory double of the Cache API: keyed by the request URL, like caches.default
    const store = new Map();
    const cache = {
      async match(req) { return store.get(new URL(req.url).toString())?.clone(); },
      async put(req, res) { store.set(new URL(req.url).toString(), res); },
    };
    const cached = new RenderWorker(loader, origin, undefined, null, cache);
    const hit = (p, init) => cached.fetch(new Request(`http://render:3000${p}`, init));

    expect(await (await hit('/page?rev=1')).text(), 'first request renders').toBe('echo:r1:');
    await new Promise((r) => setTimeout(r, 10)); // put() is fire-and-forget
    const key = [...store.keys()].find((k) => k.includes('__mosetta_rev='));
    expect(key, 'the key carries the revision, not just the URL').toContain('__mosetta_rev=shell%3Ahome%3A1');
    expect(store.get(key).headers.get('cache-control'), 'the stored copy carries its own freshness: ten minutes, a safety net').toContain('max-age=600');

    // the isolate's env is compose-time: a changed TAG proves the answer came from the cache
    state.echo = state.echo.replace("'echo:'", "'fresh:'");
    const served = await hit('/page?rev=1');
    expect(await served.text(), 'second request: served from the cache').toBe('echo:r1:');
    expect(served.headers.get('cache-control'), 'a reader never gets the edge\'s own freshness — the render set none').toBeNull();
    expect(await (await hit('/page?rev=2')).text(), 'a new revision is a new key → renders').toMatch(/^(echo|fresh):r2:$/);
    // a DEPLOY of the code (the provider's generation moves) under the same revision: the page
    // cached before it pins the old artifacts by integrity — it must not be served again
    state.version = String(Number(state.version) + 1);
    expect(await (await hit('/page?rev=1')).text(), 'a new generation is a new key → renders again').toBe('fresh:r1:');
    await new Promise((r) => setTimeout(r, 10));
    expect([...store.keys()].filter((k) => k.includes('shell%3Ahome%3A1')).length, 'one entry per generation').toBe(2);
    // a deploy that changes ONLY browser code: the private aggregate is byte-identical (same
    // ETag), the public catalog carries the new integrities — still a new generation
    state.echo = state.echo.replace("'fresh:'", "'client:'");
    state.catalog = String(Number(state.catalog) + 1);
    expect(await (await hit('/page?rev=1')).text(), 'a new public catalog is a new key → renders again').toBe('client:r1:');
    await new Promise((r) => setTimeout(r, 10));
    expect([...store.keys()].filter((k) => k.includes('shell%3Ahome%3A1')).length, 'the catalog is part of the generation').toBe(3);
    expect(await (await hit('/preview')).text(), 'a preview is never cached').toMatch(/^(echo|fresh|client):draft:$/);
    await new Promise((r) => setTimeout(r, 10));
    expect([...store.keys()].some((k) => k.includes('preview')), 'no preview entry in the store').toBe(false);
    expect(await (await hit('/iso', { method: 'POST', body: 'B' })).text(), 'a foreign cacheId passes through').toMatch(/^(echo|fresh|client):hello:B$/);
    state.echo = state.echo.replace("'client:'", "'echo:'");
  });

  it('keeps a live page\'s verdict for the content\'s generation: the router is not woken while it stays', async () => {
    const store = new Map();
    const cache = {
      async match(req) { return store.get(new URL(req.url).toString())?.clone(); },
      async put(req, res) { store.set(new URL(req.url).toString(), res); },
    };
    const kept = new RenderWorker(loader, origin, undefined, null, cache);
    const steps = async (p) => {
      const res = await kept.fetch(new Request(`http://render:3000${p}`));
      await res.text();
      await new Promise((r) => setTimeout(r, 10)); // put() is fire-and-forget
      return (res.headers.get('server-timing') ?? '').split(', ').map((e) => e.split(';')[0]);
    };
    expect(await steps('/page?rev=7'), 'no marker: the router answers').toContain('route');
    expect(await steps('/page?rev=7'), 'no marker: no verdict is kept').toContain('route');
    state.generation = 'a';
    expect(await steps('/page?rev=7'), 'the first request with a marker asks the router').toContain('route');
    const again = await steps('/page?rev=7');
    expect(again, 'the same generation: the kept verdict').toContain('verdict');
    expect(again, 'and no router').not.toContain('route');
    state.generation = 'b';
    expect(await steps('/page?rev=7'), 'a publish (a new marker): the router again').toContain('route');
    expect(await steps('/preview'), 'a preview is never kept').toContain('route');
    expect(await steps('/preview'), 'a preview is never kept').toContain('route');
    // the render is kept per content generation too: without a marker, under a, under b
    expect([...store.keys()].filter((k) => k.includes('__mosetta_rev=shell%3Ahome%3A7')).length).toBe(3);
    const timing = (await kept.fetch(new Request('http://render:3000/page?rev=7'))).headers.get('server-timing');
    expect(timing, 'the answer names the versions it was made of').toMatch(/versions;dur=0;desc="code=\S+ content=g-b"/);
    state.generation = null;
  });

  it('no answer leaves keepable by a browser for longer than two days, whatever the module said', async () => {
    const res = await call('/forever');
    expect(await res.text(), 'bounded, not refused').toBe('kept');
    expect(res.headers.get('cache-control')).toBe('public, max-age=172800, immutable');
  });

  it('answers can-not-serve: no provider → 502; no Worker Loader → 501', async () => {
    const bare = new RenderWorker(loader, '');
    expect((await bare.fetch(new Request('http://x/r'))).status).toBe(502);
    const noLoader = new RenderWorker(null, origin);
    expect((await noLoader.fetch(new Request('http://x/r'))).status).toBe(501);
  });

  it('no key enters any isolate: the router reads, an action writes, a render reads — through stubs', async () => {
    // a registry WITH credentials, as a production install has
    const SECRET = { accessKeyId: 'AKIA-RUNNER-TEST', secretAccessKey: 'runner-secret-value' };
    const registry = [
      { name: 'content', store: 'content', intent: 'read-write', connector: { transport: 's3', endpoint: `${origin}__mosetta_s3__/`, bucket: 'content', credentials: SECRET } },
      { name: 'code', store: 'public-code', intent: 'read', connector: { transport: 'web', url: origin } },
      { name: 'code', store: 'private-code', intent: 'read', connector: { transport: 'web', url: `${origin}private/` } },
    ];
    const keyedLoader = fakeLoader();
    const keyed = new RenderWorker(keyedLoader, origin, undefined, registry);
    const hit = (p) => keyed.fetch(new Request(`http://render:3000${p}`, { method: 'POST', body: 'x' }));

    const action = await (await hit('/action')).json();
    expect(action, 'an action is granted read-write: its write goes out, signed by the runner').toEqual({ intent: 'read-write', write: 'status 200', read: 404 });
    const render = await (await hit('/render')).json();
    expect(render.intent, 'a render is granted read only').toBe('read');
    expect(render.write, 'and its write is refused by the capability, before any request').toMatch(/^refused: .*read-only/);

    expect(keyedLoader.envs.size, 'router + two targets were composed').toBe(3);
    for (const [name, env] of keyedLoader.envs) {
      const wire = JSON.stringify(env);
      expect(wire, `${name}: no key id`).not.toContain(SECRET.accessKeyId);
      expect(wire, `${name}: no secret`).not.toContain(SECRET.secretAccessKey);
      expect(wire, `${name}: not even the store's address`).not.toContain('__mosetta_s3__');
    }
    const routerEnv = [...keyedLoader.envs].find(([name]) => name.startsWith('router:'))[1];
    expect(routerEnv.PROVIDERS[0].connector, 'the router sees a capability reference').toEqual({ transport: 'capability', binding: 'STORE_0' });
    expect(routerEnv.PROVIDERS[0].intent, 'and a read-only one').toBe('read');
  });

  it('a site asks for what it lacks BY REFERENCE: composed from the public store, replayed, learned for its next isolates', async () => {
    const SECRET = { accessKeyId: 'AKIA-SITE-TEST', secretAccessKey: 'site-secret-value' };
    const registry = [
      { name: 'content', store: 'content', intent: 'read-write', connector: { transport: 's3', endpoint: `${origin}__mosetta_s3__/`, bucket: 'content', credentials: SECRET } },
      { name: 'code', store: 'public-code', intent: 'read', connector: { transport: 'web', url: origin } },
      { name: 'code', store: 'private-code', intent: 'read', connector: { transport: 'web', url: `${origin}private/` } },
    ];
    const siteLoader = fakeLoader();
    const site = new RenderWorker(siteLoader, origin, undefined, registry);
    const hit = () => site.fetch(new Request('http://render:3000/site'));
    const first = await hit();
    expect(first.status, 'the client gets the replayed answer, never the request to the runner').toBe(200);
    expect(first.headers.get('server-timing'), 'the recomposition is visible in the timing').toMatch(/recompose;dur=0;desc="learned=1"/);
    expect(await first.json()).toEqual({
      composed: true,
      extra: 'extra-code',
      generation: null,
      draft: expect.stringMatching(/^refused: .*drafts are not granted/),
      replayed: true,
    });
    const sites = () => [...siteLoader.envs.keys()].filter((n) => n.includes('site:'));
    expect(sites().length, 'the set the router composed, then the set with what it lacked').toBe(2);
    expect(sites()[1], 'named by the learned ids').toContain('+rl:');
    const again = await (await hit()).json();
    expect(again.replayed, 'the next request finds the learned module from the start').toBe(false);
    expect(again.composed).toBe(true);
    expect(sites().length, 'in the same isolate').toBe(2);
  });

  it('the session cookie reaches no isolate — the router or the target — while the project\'s own cookies do', async () => {
    const res = await call('/headers', { headers: { cookie: 'theme=dark; mosetta-session=platform-wide-token; cart=1', 'x-test-identity': 'kept' } });
    expect(await res.json()).toEqual({ routerSawCookie: 'theme=dark; cart=1', cookie: 'theme=dark; cart=1', identity: 'kept' });
    const alone = await call('/headers', { headers: { cookie: 'mosetta-session=platform-wide-token' } });
    expect((await alone.json()).cookie, 'nothing left: no cookie header at all').toBeNull();
  });

  it('an isolate cannot set the session cookie; its own cookies go out', async () => {
    const res = await call('/headers');
    expect(res.headers.getSetCookie()).toEqual(['theme=dark; Path=/']);
  });

  it('two projects on one host never share an isolate: the scope is part of every isolate name', async () => {
    const shared = fakeLoader();
    const a = new RenderWorker(shared, origin, undefined, null, null, 'project-a');
    const b = new RenderWorker(shared, origin, undefined, null, null, 'project-b');
    await a.fetch(new Request('http://render:3000/iso', { method: 'POST', body: 'x' }));
    await b.fetch(new Request('http://render:3000/iso', { method: 'POST', body: 'x' }));
    const routers = shared.log.filter((n) => n.startsWith('router:'));
    const targets = shared.log.filter((n) => n.startsWith('iso:'));
    expect(routers, 'a router per project').toHaveLength(2);
    expect(targets, 'a target isolate per project').toHaveLength(2);
    expect(routers.some((n) => n.includes('project-a')) && routers.some((n) => n.includes('project-b'))).toBe(true);
  });
});
