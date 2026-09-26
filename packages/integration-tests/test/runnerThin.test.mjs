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
  router: `export default {
    async fetch(request, env) {
      const url = new URL(request.url);
      const json = (v) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
      if (url.pathname === '/r') return json({ v: 1, respond: { status: 418, headers: { 'x-router': 'yes' }, body: 'teapot-v1' } });
      if (url.pathname === '/veil') return json({ v: 1, respond: { status: 200, body: 'router-saw-body:' + (await request.text()) } });
      if (url.pathname === '/iso') return json({ v: 1, isolate: { cacheId: 'echo', modules: { 'module.js': { store: 'provider-private', path: 'echo.js' } }, data: { TAG: 'hello' } } });
      // a LIVE page render: the shell strategy's cacheId shape — the runner may cache it by revision
      if (url.pathname === '/page') return json({ v: 1, isolate: { cacheId: 'shell:home:' + (url.searchParams.get('rev') ?? '1'), modules: { 'module.js': { store: 'provider-private', path: 'echo.js' } }, data: { TAG: 'r' + (url.searchParams.get('rev') ?? '1') } } });
      if (url.pathname === '/preview') return json({ v: 1, isolate: { cacheId: 'shell:preview', modules: { 'module.js': { store: 'provider-private', path: 'echo.js' } }, data: { TAG: 'draft' } } });
      if (url.pathname === '/missing') return json({ v: 1, isolate: { cacheId: 'gone', modules: { 'module.js': { store: 'provider-private', path: 'nope.js' } } } });
      if (url.pathname === '/badv') return json({ nonsense: true });
      if (url.pathname === '/boom') throw new Error('router exploded');
      return json({ v: 1, respond: { status: 404, body: 'none' } });
    },
  };`,
  echo: `export default {
    async fetch(request, env) {
      return new Response('echo:' + env.TAG + ':' + (await request.text()));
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
    // bundle the real RenderWorker (pulls @distrojs/router/core: schema + glue + stores)
    const bundled = await esbuild.build({
      entryPoints: [path.resolve(here, '..', '..', 'server', 'src', 'RenderWorker.ts')],
      bundle: true, format: 'esm', platform: 'neutral', target: 'es2022', write: false, logLevel: 'silent',
    });
    ({ RenderWorker } = await importCode(bundled.outputFiles[0].text));

    server = http.createServer((req, res) => {
      const p = new URL(req.url, 'http://x').pathname;
      // config.json — an object of the content store: the runner reads it in S3 form
      if (p === '/__distrojs_s3__/content/config.json') {
        if (state.config) return res.writeHead(200).end(JSON.stringify(state.config));
        return res.writeHead(404).end('no app config');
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
    expect((await call('/__distrojs_ping__')).status).toBe(204);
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
      headers: { 'x-distrojs-provider': origin },
    }));
    expect((await known.text()).startsWith('echo:'), 'registered bucket in the header → served').toBe(true);
    const foreign = await worker.fetch(new Request('http://render:3000/iso', {
      headers: { 'x-distrojs-provider': 'http://evil.example/' },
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
    const [key] = [...store.keys()];
    expect(key, 'the key carries the revision, not just the URL').toContain('__distrojs_rev=shell%3Ahome%3A1');
    expect(store.get(key).headers.get('cache-control'), 'the stored copy carries its own long freshness').toContain('max-age=31536000');

    // the isolate's env is compose-time: a changed TAG proves the answer came from the cache
    state.echo = state.echo.replace("'echo:'", "'fresh:'");
    expect(await (await hit('/page?rev=1')).text(), 'second request: served from the cache').toBe('echo:r1:');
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

  it('answers can-not-serve: no provider → 502; no Worker Loader → 501', async () => {
    const bare = new RenderWorker(loader, '');
    expect((await bare.fetch(new Request('http://x/r'))).status).toBe(502);
    const noLoader = new RenderWorker(null, origin);
    expect((await noLoader.fetch(new Request('http://x/r'))).status).toBe(501);
  });
});
