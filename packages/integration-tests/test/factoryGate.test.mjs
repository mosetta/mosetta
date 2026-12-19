// THE RUNNER (no router). FactoryGate decides where a request goes from data it holds
// itself — a server action by its path, the preview of a draft by its token, any other address
// a page of the project's SITE, composed with the closure of what the published site uses
// (`roots.json`, derived from the live revisions when the store has none) — and executes it:
// stores mapped, code fetched by store refs, composed with the universal glue. Run in plain node
// with a fake Worker Loader that runs the glue; the REAL workerd path is covered by siteIsolate,
// serverActionE2E and the workbench e2e.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tileArtifactPath } from '@mosetta/core/naming';
import { checkVariants } from './helpers/variantVisits.mjs';
import { fakeWorkerLoader as fakeLoader } from './fakeWorkerLoader.mjs';
import { factoryPreviewGrant, factoryStoreGrant } from './harness/factoryPreview.mjs';
import { STORE_INDEX_KEY, serveThreeTierCatalog } from './helpers/threeTierFixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const importCode = (code) =>
  import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);

const MAIN = 'x@1.0.0/main/component';
const OTHER = 'x@1.0.0/other/component';
const HELLO = 'x@1.0.0/hello/component';
const EXTRA = 'x@1.0.0/extra/component';
const ACTION = 'x@1.0.0/probe/server';
const MAIN_ENGINE = 'x@1.0.0/main/ssr';
const OTHER_ENGINE = 'x@1.0.0/other/ssr';
// two pages on the main root, one on the other: the main root's facet is the site's engine
const ROOTS = { v: 1, pages: { home: { root: MAIN, refs: [HELLO, MAIN] }, about: { root: MAIN, refs: [MAIN] }, side: { root: OTHER, refs: [OTHER] } }, prefabs: {} };

const state = {
  version: '1', // the private aggregate's generation — the code epoch
  catalog: '1', // the public catalog's generation — browser-only modules live only there
  generation: null, // the content's generation marker; null → 404 → nothing kept at the edge
  roots: ROOTS, // null → 404 → derived from the live revisions
  routes: [], // optional published routes in manifest.json (e.g. private: true)
  published: [], // publish markers, for the derivation
  docs: {}, // `pages/<name>/versions/<rev>.json` → doc, for the derivation
  metas: {}, // published projection verifies the revision against its real metadata
  config: null, // the project's content config; null → 404 → the default query policy
  icon: null, // the site's own icon: { pointer, pictures: { <tag>: picture } }; null → 404 → none of its own
  fail: {}, // path → how many next reads answer 503 (a store that fails)
  hits: {}, // path → reads served
  manifestFullReads: 0, // full 200 reads of manifest.json (not 304)
  helloIntegrity: null, // the catalog's integrity of the hello block; null — none named
  helloCode: "export default 'hello';", // what the store serves as the hello block
  granted: null, // what an action wrote into a store granted to actions only
  // the main ENGINE: a site that answers by path — and hands /side over to the other engine
  engine: `const TAG = 'echo';
  let sideHits = 0;
  let queryHits = 0;
  let htmlHits = 0;
  export default {
    async fetch(request, env) {
      const url = new URL(request.url);
      const json = (v, init = {}) => new Response(JSON.stringify(v), { ...init, headers: { 'content-type': 'application/json' } });
      if (url.pathname === '/side' && !request.headers.has('x-mosetta-site-engine')) {
        sideHits += 1;
        return new Response(null, { status: 421, headers: { 'x-mosetta-site-engine': '${OTHER_ENGINE}' } });
      }
      if (url.pathname === '/side-hits') return json({ sideHits });
      if (url.pathname === '/catalog') {
        const catalog = env.CATALOG_MODULE ? (await import('./' + env.CATALOG_MODULE)).default : null;
        return json({ inEnv: Boolean(env.PROVIDERS && env.PROVIDERS[0] && env.PROVIDERS[0].modules), module: env.CATALOG_MODULE ?? null, ids: catalog ? catalog.map((e) => e.id) : null, composed: env.COMPOSED });
      }
      if (url.pathname === '/degraded') return new Response('shell only ' + Math.random(), { headers: { 'x-mosetta-degraded': '1' } });
      if (url.pathname === '/locale') return new Response(request.headers.get('accept-language'), { headers: { vary: 'Accept-Language' } });
      if (url.pathname === '/validated') return new Response(String(++queryHits), { headers: { 'cache-control': 'public, no-cache' } });
      if (url.pathname === '/short') return new Response('fresh', { headers: { 'cache-control': 'max-age=90, s-maxage=4' } });
      if (url.pathname === '/personal') return new Response('for one ' + Math.random(), { headers: { 'cache-control': 'private, no-store' } });
      if (url.pathname === '/bigrefs') return new Response('x'.repeat(200 * 1024), { status: 409, headers: { 'x-mosetta-recompose-refs': '1' } });
      if (url.pathname === '/greedy-refs') return new Response(JSON.stringify({ ids: ['${EXTRA}'] }), { status: 409, headers: { 'x-mosetta-recompose-refs': '1' } });
      if (url.pathname === '/query') return new Response('search=' + url.search + '|n=' + (++queryHits));
      if (url.pathname === '/html-pub' || url.pathname === '/html-priv') {
        const body = '<!doctype html><html><body>render=' + (++htmlHits)
          + '|gen=' + String(request.headers.get('x-mosetta-content-generation'))
          + '|cookie=' + String(request.headers.get('cookie'))
          + '|custom=' + String(request.headers.get('x-custom'))
          + '|auth=' + String(request.headers.get('authorization'))
          + '</body></html>';
        return new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      if (url.pathname === '/forever') return new Response('kept', { headers: { 'cache-control': 'public, max-age=31536000, immutable' } });
      if (url.pathname === '/headers') {
        const headers = new Headers({ 'content-type': 'application/json' });
        headers.append('set-cookie', 'mosetta-session=forged; Domain=mosetta.org; Path=/');
        headers.append('set-cookie', 'theme=dark; Path=/');
        return new Response(JSON.stringify({
          cookie: request.headers.get('cookie'),
          identity: request.headers.get('x-test-identity'),
          recomposed: request.headers.get('x-mosetta-recomposed'),
          engine: request.headers.get('x-mosetta-site-engine'),
          generation: request.headers.get('x-mosetta-content-generation'),
        }), { headers });
      }
      if (url.pathname === '/private-carriers') return json({
        authorization: request.headers.get('authorization'), siteKey: request.headers.get('x-mosetta-site'),
        identity: request.headers.get('x-mosetta-identity'), access: request.headers.get('x-mosetta-project-access'),
        cookie: request.headers.get('cookie'),
      });
      const composed = env.COMPOSED ?? [];
      if (url.pathname === '/variant-loader') {
        const id = request.headers.get('x-mosetta-variants') === 'x:choose=B' ? '${EXTRA}' : '${HELLO}';
        if (!composed.includes(id)) {
          return new Response(JSON.stringify({ ids: [id] }), { status: 409, headers: { 'x-mosetta-recompose-refs': '1' } });
        }
        return json({ composed, text: (await import('./' + id + '.js')).default });
      }
      if (url.pathname === '/learn') {
        const replayed = request.headers.has('x-mosetta-recomposed');
        if (!composed.includes('${EXTRA}') && !replayed) {
          return new Response(JSON.stringify({ ids: ['${EXTRA}'] }), { status: 409, headers: { 'x-mosetta-recompose-refs': '1' } });
        }
        const extra = composed.includes('${EXTRA}') ? (await import('./' + '${EXTRA}' + '.js')).default : null;
        return json({ composed: composed.includes('${EXTRA}'), extra, replayed });
      }
      if (url.pathname === '/grants') {
        const ref = env.CONTENT_PROVIDER;
        const cap = ref && ref.connector && env[ref.connector.binding];
        const attempt = async (f) => { try { return 'status ' + (await f()).status; } catch (e) { return 'refused: ' + e.message; } };
        return json({
          intent: ref && ref.intent,
          draft: cap ? await attempt(() => cap.get('pages/home/drafts/draft-one1.json')) : 'no stub',
          write: cap ? await attempt(() => cap.put('pages/probe.json', '{}')) : 'no stub',
        });
      }
      return new Response([TAG, env.SITE_ENGINE, env.PREVIEW ? 'preview' : 'live', request.headers.get('x-mosetta-content-generation') ?? 'none',
        composed.includes('${HELLO}') ? 'hello' : 'no-hello', url.pathname, await request.text()].join(':'));
    },
  };`,
  other: `export default {
    async fetch(request, env) {
      return new Response('other:' + env.SITE_ENGINE + ':' + (request.headers.get('x-mosetta-site-engine') ?? '-'));
    },
  };`,
  // a server action probing the store it was granted: may it write, may it read
  probe: `export default {
    async fetch(request, env) {
      const cap = (env.PROVIDERS ?? []).find((p) => p.connector && p.connector.transport === 'capability');
      const stub = cap && env[cap.connector.binding];
      let write = 'no stub';
      if (stub) {
        try { write = 'status ' + (await stub.put('pages/probe.json', '{}')).status; } catch (e) { write = 'refused: ' + e.message; }
      }
      const read = stub ? (await stub.get('config.json')).status : 'no stub';
      const base = { intent: cap && cap.intent, write, read, body: await request.text() };
      if (request.headers.has('x-action-echo')) {
        return new Response(JSON.stringify({ ...base, cookie: request.headers.get('cookie'), custom: request.headers.get('x-custom') }));
      }
      return new Response(JSON.stringify(base));
    },
  };`,
};

describe('the factory gate', () => {
  let server = null;
  let origin = '';
  let loader = null;
  let worker = null;
  let FactoryGate = null;
  let previewGrant = null;

  const call = (pathOrUrl, init) => {
    const request = new Request(`http://render:3000${pathOrUrl}`, init);
    const selected = new URL(request.url).searchParams.get('previewToken');
    return worker.fetch(request, undefined, selected === 'home.draft-one1' ? previewGrant : undefined);
  };
  const sites = (log) => log.filter((n) => n.includes(':site:') || n.includes(':site-preview:'));

  beforeAll(async () => {
    const bundled = await esbuild.build({
      entryPoints: [path.resolve(here, '..', '..', 'server', 'src', 'FactoryGate.ts')],
      bundle: true, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], target: 'es2022', write: false, logLevel: 'silent',
    });
    ({ FactoryGate } = await importCode(bundled.outputFiles[0].text));

    server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://x');
      const p = url.pathname;
      const S3 = '/__mosetta_s3__/content/';
      state.hits[p] = (state.hits[p] ?? 0) + 1;
      if (state.fail[p] > 0 && (p === `${S3}manifest.json` || !req.headers['if-none-match'])) {
        state.fail[p] -= 1;
        return res.writeHead(503).end('the store is down');
      }
      if (p === `${S3}manifest.json`) {
        if (!state.roots) return res.writeHead(404).end('NoSuchKey');
        const etag = state.generation ? `"g-${state.generation}"` : null;
        if (etag && req.headers['if-none-match'] === etag) return res.writeHead(304, { ETag: etag }).end();
        state.manifestFullReads += 1;
        const cfg = state.config ?? {};
        const manifestConfig = {
          ...(cfg.languages !== undefined ? { languages: cfg.languages } : {}),
          ...(cfg.namespace !== undefined ? { namespace: cfg.namespace } : {}),
          ...(Array.isArray(cfg.cache?.ignoreQuery) ? { ignoredQueryParams: cfg.cache.ignoreQuery } : {}),
        };
        const manifest = {
          version: 1,
          revision: 1,
          generation: state.generation ?? '',
          config: manifestConfig,
          icon: state.icon?.pointer ?? null,
          routes: state.routes,
          gone: [],
          prefabs: {},
          roots: state.roots,
        };
        return res.writeHead(200, { 'content-type': 'application/json', ...(etag ? { ETag: etag } : {}) }).end(JSON.stringify(manifest));
      }
      if (p === `${S3}roots.json`) {
        if (!state.roots) return res.writeHead(404).end('NoSuchKey');
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(state.roots));
      }
      if (p === `${S3}config.json`) {
        if (!state.config) return res.writeHead(404).end('NoSuchKey');
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(state.config));
      }
      if (p === `${S3}icon.json`) {
        if (!state.icon) return res.writeHead(404).end('NoSuchKey');
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(state.icon.pointer));
      }
      const picture = /^\/__mosetta_s3__\/content\/icons\/([0-9a-f]{12})\.json$/.exec(p);
      if (picture) {
        const kept = state.icon?.pictures[picture[1]];
        return kept ? res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(kept)) : res.writeHead(404).end('NoSuchKey');
      }
      if (p === `${S3}generation.json`) {
        if (!state.generation) return res.writeHead(404).end('no marker');
        const etag = `"g-${state.generation}"`;
        if (req.headers['if-none-match'] === etag) return res.writeHead(304, { ETag: etag }).end();
        return res.writeHead(200, { ETag: etag }).end('{}');
      }
      if (p === S3 && url.searchParams.has('prefix')) {
        const prefix = url.searchParams.get('prefix') ?? '';
        const keys = state.published.map((k) => `pages/published/${k}`).filter((k) => k.startsWith(prefix));
        return res.writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ Name: 'content', Prefix: prefix, IsTruncated: false, Contents: keys.map((Key) => ({ Key, Size: 0, ETag: `"${Key}"` })) }));
      }
      const version = /^\/__mosetta_s3__\/content\/(pages\/[^/]+\/versions\/\d+\.json)$/.exec(p);
      if (version) {
        const doc = state.docs[version[1]];
        return doc ? res.writeHead(200).end(JSON.stringify(doc)) : res.writeHead(404).end('NoSuchKey');
      }
      const meta = /^\/__mosetta_s3__\/content\/(pages\/[^/]+\/page\.json)$/.exec(p);
      if (meta) {
        const value = state.metas[meta[1]];
        return value ? res.writeHead(200).end(JSON.stringify(value)) : res.writeHead(404).end('NoSuchKey');
      }
      if (p === `${S3}pages/home/drafts/draft-one1.json`) return res.writeHead(200).end(JSON.stringify({ reference: MAIN, children: [] }));
      if (p === `${S3}pages/probe.json` && req.method === 'PUT') return res.writeHead(200).end();
      if (p === '/grants/platform/x.txt' && req.method === 'PUT') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          state.granted = { body: Buffer.concat(chunks).toString(), ifNoneMatch: req.headers['if-none-match'] ?? null };
          res.writeHead(200).end();
        });
        return undefined;
      }
      if (p.startsWith('/private/')) {
        // the server modules of the site: an action runs only when a private catalog names it
        const priv = [MAIN_ENGINE, OTHER_ENGINE, ACTION].map((id) => ({ id, dependencies: [] }));
        priv.push(...(state.selectors ?? []));
        if (serveThreeTierCatalog(req, res, p.slice('/private/'.length), `gen-${state.version}`, priv, { includeDeps: false })) {
          return undefined;
        }
      }
      const hello = { id: HELLO, dependencies: [], ...(state.helloIntegrity ? { integrity: state.helloIntegrity } : {}) };
      if (serveThreeTierCatalog(req, res, p.slice(1), `cat-${state.catalog}`, [hello, { id: EXTRA, dependencies: [] }])) {
        return undefined;
      }
      const privatePath = (id) => `/private/${tileArtifactPath(id)}`;
      const publicPath = (id) => `/${tileArtifactPath(id)}`;
      if (p === privatePath(MAIN_ENGINE)) return res.writeHead(200).end(state.engine);
      if (p === privatePath(OTHER_ENGINE)) return res.writeHead(200).end(state.other);
      if (state.selectors?.some(({ id }) => p === privatePath(id))) return res.writeHead(200).end(state.probe);
      if (p === privatePath(ACTION)) return res.writeHead(200).end(state.probe);
      if (p === publicPath(HELLO)) {
        state.hits[`${p}${url.search}`] = (state.hits[`${p}${url.search}`] ?? 0) + 1;
        return res.writeHead(200).end(state.helloCode);
      }
      if (p === publicPath(EXTRA)) return res.writeHead(200).end("export default 'extra-code';");
      res.writeHead(404).end('nope');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://127.0.0.1:${server.address().port}/`;

    loader = fakeLoader();
    previewGrant = await factoryPreviewGrant('home.draft-one1');
    worker = new FactoryGate(loader, origin);
  }, 120_000);

  afterAll(() => {
    server?.close();
  });

  it('resolves public, private and SPA visits through only their owning palettes', async () => {
    await checkVariants(FactoryGate, origin, state);
  });

  it('composes and remembers the selected SSR modules separately on the same route', async () => {
    state.generation = 'slots';
    state.routes = [{ pattern: '/variant-loader', name: 'home', rev: 1, blob: 'pages/home/versions/1.json', variants: ['x:choose'] }];
    try {
      const gate = new FactoryGate(fakeLoader(), origin);
      const load = async (choice) => (await gate.fetch(new Request('https://demo.test/variant-loader?__exp=x:choose=' + choice))).json();
      expect(await load('B')).toEqual({ composed: [EXTRA], text: 'extra-code' });
      expect(await load('A')).toEqual({ composed: [HELLO], text: 'hello' });
      expect(await load('B')).toEqual({ composed: [EXTRA], text: 'extra-code' });
    } finally {
      state.generation = null;
      state.routes = [];
    }
  });

  it('answers ping with 204 itself', async () => {
    expect((await call('/__mosetta_ping__')).status).toBe(204);
  });

  it('a page goes to the SITE: the engine most pages use, the set of the roots, the request whole', async () => {
    const res = await call('/anything', { method: 'POST', body: 'B' });
    expect(await res.text()).toBe(`echo:${MAIN_ENGINE}:live:none:hello:/anything:B`);
    expect(sites(loader.log).some((n) => n.includes(`:site:${MAIN_ENGINE}:`)), 'the site isolate is named by its engine').toBe(true);
  });

  it('a server action goes by its path to its module; a malformed path is a 400', async () => {
    const res = await call(`/api/server-action/${ACTION}/save`, { method: 'POST', body: 'x' });
    expect(await res.json()).toEqual({ intent: 'read-write', write: 'refused: Managed writes require a typed Root executor', read: 404, body: 'x' });
    const bad = await call('/api/server-action/onlyone', { method: 'POST' });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.code).toBe('BAD_SERVER_ACTION_ROUTE');
  });

  it('resolves private execution only after matching an action or custom handler, never for public rendering', async () => {
    const seen = [];
    const gate = new FactoryGate(fakeLoader(), origin);
    const roots = state.roots;
    state.roots = { ...ROOTS, pages: { ...ROOTS.pages,
      hook: { refs: [], endpoint: { pattern: '/private-hook', kind: 'handler', module: ACTION, handler: 'incoming' } },
    } };
    const execute = (request, target) => {
      seen.push({ target, url: request.url });
      return Promise.resolve(new Response('blocked before execution', { status: 403 }));
    };
    const invoke = (path, init) => gate.fetch(new Request(`http://render:3000${path}`, init),
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, execute);
    try {
      expect((await invoke('/public', { headers: { authorization: 'malformed' } })).status).toBe(200);
      expect(seen).toEqual([]);
      expect((await invoke(`/api/server-action/${ACTION}/save`, { method: 'POST' })).status).toBe(403);
      expect(seen[0].target).toMatchObject({ moduleId: ACTION, endpoint: null });
      expect(seen[0].target.source).toBeTruthy();
      expect((await invoke('/private-hook')).status).toBe(403);
      expect(seen[1].target).toMatchObject({ moduleId: ACTION, endpoint: { address: 'hook', handler: 'incoming' } });
      expect(seen).toHaveLength(2);
    } finally {
      state.roots = roots;
    }
  });

  it('uses late request grants while preserving the action body and avoids starting a refused isolate', async () => {
    const seen = fakeLoader();
    const gate = new FactoryGate(seen, origin);
    const asked = () => new Request(`http://render:3000/api/server-action/${ACTION}/save`, { method: 'POST', body: 'intact-body' });
    const refused = await gate.fetch(asked(), undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      () => Promise.resolve(new Response(null, { status: 403 })));
    expect(refused.status).toBe(403);
    expect(seen.log).toEqual([]);
    let grantCalls = 0;
    const response = await gate.fetch(asked(), undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      (request) => Promise.resolve({ request, store: (_grant, inward, view) => {
        grantCalls += 1;
        expect(inward.bodyUsed).toBe(false);
        expect(view).toBe('action');
        return { get: () => Promise.resolve(new Response(null, { status: 404 })),
          put: () => Promise.resolve(new Response(null, { status: 409 })) };
      } }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ intent: 'read-write', write: 'status 409', read: 404, body: 'intact-body' });
    expect(grantCalls).toBeGreaterThan(0);
  });

  it('replaces the private callback capability for the same caller and warm action code', async () => {
    const seen = fakeLoader();
    const gate = new FactoryGate(seen, origin);
    const probe = state.probe;
    state.probe = `let calls = 0; export default { async fetch(request, env) {
      calls += 1;
      return Response.json({ calls, callback: await (await env.CALLER_OUTBOUND.fetch(new Request('https://site.test/tools'))).json() });
    } };`;
    try {
      for (const [index, marker] of ['first', 'second'].entries()) {
        const response = await gate.fetch(new Request(`http://render:3000/api/server-action/${ACTION}/save`, {
          method: 'POST', headers: { 'x-mosetta-identity': JSON.stringify({ id: 'alice', kind: 'program', may: [] }) },
        }), undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        (request) => Promise.resolve({ request, callerOutbound: { fetch: () => Promise.resolve(Response.json({ marker })) } }));
        expect(await response.json()).toEqual({ calls: index + 1, callback: { marker } });
      }
      expect(seen.log).toHaveLength(1);
    } finally {
      state.probe = probe;
    }
  });

  it('a named code grant reaches only its action and cannot bypass the typed Root writer', async () => {
    const grant = { name: 'platform:public-code', store: 'public-code', intent: 'read-write', connector: { transport: 's3', endpoint: origin, bucket: 'grants', prefix: 'platform/' } };
    const granted = new FactoryGate(fakeLoader(), origin, undefined, null, null, '', 0, [grant]);
    const probe = state.probe;
    state.probe = `export default {
      async fetch(request, env) {
        const named = (env.PROVIDERS ?? []).find((p) => p.name === 'platform:public-code');
        const stub = named && env[named.connector.binding];
        let res = null, error = null;
        try { res = stub ? await stub.put('x.txt', 'bytes', { ifNoneMatch: '*' }) : null; } catch (cause) { error = cause.message; }
        return new Response(JSON.stringify({ binding: named ? named.connector.binding : null, intent: named ? named.intent : null, status: res ? res.status : null, error }));
      },
    };`;
    try {
      const res = await granted.fetch(new Request(`http://render:3000/api/server-action/${ACTION}/save`, { method: 'POST' }));
      expect(await res.json()).toEqual({ binding: 'GRANT_0', intent: 'read-write', status: null, error: 'Managed writes require a typed Root executor' });
      expect(state.granted, 'no unsigned physical write was attempted').toBeNull();
      // the runner without grants offers none
      const plain = await new FactoryGate(fakeLoader(), origin).fetch(new Request(`http://render:3000/api/server-action/${ACTION}/save`, { method: 'POST' }));
      expect((await plain.json()).binding).toBeNull();
    } finally {
      state.probe = probe;
    }
  });

  it('refreshes capabilities on a warm action across users while keeping different projects out of shared globals', async () => {
    const seen = fakeLoader();
    const staticEnvs = [];
    const isolated = { get: (name, factory) => seen.get(name, async () => {
      const code = await factory();
      staticEnvs.push(code.env);
      return code;
    }) };
    const projectA = new FactoryGate(isolated, origin, undefined, null, null, 'project-a');
    const projectB = new FactoryGate(isolated, origin, undefined, null, null, 'project-b');
    const probe = state.probe;
    state.probe = `let first = null; export default {
      async fetch(request, env) {
        const value = await env.SECRETS.get('KEY');
        const who = JSON.parse(request.headers.get('x-mosetta-identity') || 'null')?.id ?? null;
        first ??= value;
        return Response.json({ value, who, first });
      }
    };`;
    const word = (id, permission = '*') => JSON.stringify({ id, may: [{ projectId: 'project', permission, scopeId: '*' }] });
    const invoke = async (gate, identity, value) => {
      const response = await gate.fetch(new Request(`http://render:3000/api/server-action/${ACTION}/save`, {
        method: 'POST', headers: { 'x-mosetta-identity': identity },
      }), undefined, undefined, undefined, () => ({ get: () => Promise.resolve(value) }));
      expect(response.status).toBe(200);
      return response.json();
    };
    try {
      expect(await invoke(projectA, word('alice'), 'first')).toEqual({ value: 'first', who: 'alice', first: 'first' });
      expect(await invoke(projectA, word('alice'), 'fresh')).toEqual({ value: 'fresh', who: 'alice', first: 'first' });
      expect(await invoke(projectA, word('bob'), 'bob')).toEqual({ value: 'bob', who: 'bob', first: 'first' });
      expect(await invoke(projectA, word('alice', 'content.read'), 'limited')).toEqual({ value: 'limited', who: 'alice', first: 'first' });
      expect(seen.log, 'different users and allowances in one project share one warm action worker').toHaveLength(1);
      expect(await invoke(projectB, word('carol'), 'proj-b-secret')).toEqual({ value: 'proj-b-secret', who: 'carol', first: 'proj-b-secret' });
      expect(seen.log, 'a second project gets its own isolated custom-palette worker').toHaveLength(2);
      expect(staticEnvs.every((env) => !('SECRETS' in env) && !('DATABASE' in env) && !Object.keys(env).some((key) => /^STORE_|^GRANT_/.test(key)))).toBe(true);
    } finally {
      state.probe = probe;
    }
  });

  it('gives a store grant the effective request after public rendering has dropped identity', async () => {
    const registry = [
      { name: 'content', store: 'content', intent: 'read-write', connector: {
        transport: 's3', endpoint: `${origin}__mosetta_s3__/`, bucket: 'content',
        credentials: { accessKeyId: 'test-id', secretAccessKey: 'test-key' },
      } },
      { name: 'public', store: 'public-code', intent: 'read', connector: { transport: 'web', url: origin } },
      { name: 'private', store: 'private-code', intent: 'read', connector: { transport: 'web', url: `${origin}private/` } },
    ];
    const granted = new FactoryGate(fakeLoader(), origin, undefined, registry);
    const identities = [];
    const grant = await factoryStoreGrant((_binding, request) => {
      identities.push(request.headers.get('x-mosetta-identity'));
      expect(request.headers.get('authorization')).toBeNull();
      expect(request.headers.get('cookie') ?? '').not.toContain('private-session');
    });
    const identity = JSON.stringify({ id: 'alice', may: [{ projectId: 'project', permission: '*', scopeId: '*' }] });
    const publicResponse = await granted.fetch(new Request('http://render:3000/grants', { headers: { 'x-mosetta-identity': identity, authorization: 'Bearer private-key', cookie: 'mosetta-session=private-session' } }), undefined, grant);
    expect(publicResponse.status).toBe(200);
    expect(identities.length).toBeGreaterThan(0);
    expect(identities.every(one => one === null), 'public pre-reads and isolate grants are anonymous').toBe(true);
    identities.length = 0;
    await granted.fetch(new Request(`http://render:3000/api/server-action/${ACTION}/save`, { method: 'POST', headers: { 'x-mosetta-identity': identity } }), undefined, grant);
    expect(identities.filter(one => one !== null).length).toBeGreaterThan(0);
    expect(identities.filter(one => one !== null).every(one => one === identity)).toBe(true);
  });

  it('strips cookies/auth/custom headers on public pages while private previews and actions keep their caller', async () => {
    const headers = {
      authorization: 'Bearer site-test-key', 'x-mosetta-site': 'bridge-test-key',
      'x-mosetta-identity': JSON.stringify({ id: 'alice', may: [{ projectId: 'project', permission: '*', scopeId: '*' }] }),
      'x-mosetta-project-access': JSON.stringify({ projectId: 'project', scopeIds: ['common', 'private-blog'] }),
      cookie: 'mosetta-session=private-session; cart=1',
    };
    const publicRes = await call('/private-carriers', { headers });
    expect(publicRes.status).toBe(200);
    expect(await publicRes.json()).toEqual({ authorization: null, siteKey: null, identity: null, access: null, cookie: null });

    const previewRes = await call('/private-carriers?previewToken=home.draft-one1', { headers });
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get('cache-control')).toBe('private, no-store');
    expect(await previewRes.json()).toEqual({
      authorization: 'Bearer site-test-key',
      siteKey: null,
      identity: headers['x-mosetta-identity'],
      access: null,
      cookie: 'cart=1',
    });
    const probe = state.probe;
    state.probe = `export default { fetch(request) { return Response.json({
      authorization: request.headers.get('authorization'), siteKey: request.headers.get('x-mosetta-site'),
      identity: request.headers.get('x-mosetta-identity'), access: request.headers.get('x-mosetta-project-access'),
      cookie: request.headers.get('cookie'),
    }); } };`;
    try {
      const response = await new FactoryGate(fakeLoader(), origin).fetch(new Request(`http://render:3000/api/server-action/${ACTION}/save`, { method: 'POST', headers }));
      expect(await response.json()).toEqual({ authorization: headers.authorization, siteKey: headers['x-mosetta-site'], identity: headers['x-mosetta-identity'], access: headers['x-mosetta-project-access'], cookie: 'cart=1' });
    } finally {
      state.probe = probe;
    }
  });

  it('the project\'s secrets reach an action only — a capability for its own module, asked by name', async () => {
    const asked = [];
    const secrets = (module) => ({
      get: (name) => {
        asked.push(`${module.namespace}/${module.name}:${name}`);
        return Promise.resolve(name === 'KEY' ? 'value' : null);
      },
    });
    const seen = fakeLoader();
    const granted = new FactoryGate(seen, origin);
    const probe = state.probe;
    state.probe = `export default {
      async fetch(request, env) {
        return new Response(JSON.stringify({ value: env.SECRETS ? await env.SECRETS.get('KEY') : 'no secrets' }));
      },
    };`;
    try {
      const res = await granted.fetch(new Request(`http://render:3000/api/server-action/${ACTION}/save`, { method: 'POST' }), undefined, undefined, undefined, secrets);
      expect(await res.json()).toEqual({ value: 'value' });
      expect(asked, 'granted for the module the action is').toEqual(['x/probe:KEY']);
      await granted.fetch(new Request('http://render:3000/grants'), undefined, undefined, undefined, secrets);
      await granted.fetch(new Request('http://render:3000/grants?previewToken=home.draft-one1'), undefined, undefined, undefined, secrets);
      const others = [...seen.envs].filter(([name]) => !name.includes(':sa:'));
      expect(others.length, 'a site and its preview composed').toBeGreaterThanOrEqual(2);
      for (const [name, env] of others) expect(env.SECRETS, `${name}: a page's isolate gets none`).toBeUndefined();
      const plain = await new FactoryGate(fakeLoader(), origin).fetch(new Request(`http://render:3000/api/server-action/${ACTION}/save`, { method: 'POST' }));
      expect(await plain.json(), 'the runner without the grant offers none').toEqual({ value: 'no secrets' });
    } finally {
      state.probe = probe;
    }
  });

  it('a preview goes to the site\'s preview twin', async () => {
    expect(await (await call('/x?previewToken=home.draft-one1')).text()).toBe(`echo:${MAIN_ENGINE}:preview:none:hello:/x:`);
    expect(sites(loader.log).some((n) => n.includes(`:site-preview:${MAIN_ENGINE}:`))).toBe(true);
  });

  it('a page of ANOTHER ENGINE is handed over: replayed in that engine\'s site, the address remembered', async () => {
    expect(await (await call('/side')).text(), 'the other engine\'s site, told it was handed the page').toBe(`other:${OTHER_ENGINE}:${OTHER_ENGINE}`);
    expect(await (await call('/side')).text(), 'the next request goes there straight — nothing to hand over').toBe(`other:${OTHER_ENGINE}:-`);
    expect((await (await call('/side-hits')).json()).sideHits, 'the second request went straight to the other engine').toBe(1);
    expect(sites(loader.log).some((n) => n.includes(`:site:${OTHER_ENGINE}:`))).toBe(true);
  });

  it('a site asks for what it lacks BY REFERENCE: composed from the public store, replayed, learned', async () => {
    const first = await call('/learn');
    expect(first.status, 'the client gets the replayed answer').toBe(200);
    expect(first.headers.get('server-timing')).toMatch(/recompose;dur=0;desc="learned=1"/);
    expect(await first.json()).toEqual({ composed: true, extra: 'extra-code', replayed: true });
    expect(sites(loader.log).some((n) => n.includes('+rl:')), 'the grown set is named by the learned ids').toBe(true);
    expect(await (await call('/learn')).json(), 'the next request finds it from the start').toEqual({ composed: true, extra: 'extra-code', replayed: false });
  });

  it('cuts greedy recompose-refs at hop = 1 (502, no third composition)', async () => {
    const res = await call('/greedy-refs');
    expect(res.status).toBe(502);
    expect(await res.text()).toContain('recompose hop limit (1) exceeded');
  });

  it('missing or empty manifest means nothing published (404), while a preview takes its draft\'s engine', async () => {
    state.roots = null;
    const missing = await call('/');
    expect(missing.status).toBe(404);
    expect(await missing.text()).toMatch(/nothing is published/);
    expect(await (await call('/p?previewToken=home.draft-one1')).text(), 'the draft\'s own root names the engine when manifest is absent').toMatch(new RegExp(`^echo:${MAIN_ENGINE}:preview:`));
    state.roots = { v: 1, pages: {}, prefabs: {} };
    const nothing = await call('/');
    expect(nothing.status).toBe(404);
    expect(await nothing.text()).toMatch(/nothing is published/);
    expect(await (await call('/p?previewToken=home.draft-one1')).text(), 'the draft\'s own root names the engine').toMatch(new RegExp(`^echo:${MAIN_ENGINE}:preview:`));
    state.roots = ROOTS;
  });

  it('answers 404 ARTIFACT_NOT_FOUND when the engine\'s artifact is missing', async () => {
    state.roots = { v: 1, pages: { gone: { root: 'x@1.0.0/gone/component', refs: [] } }, prefabs: {} };
    const res = await call('/');
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe('ARTIFACT_NOT_FOUND');
    state.roots = ROOTS;
  });

  it('treats the provider header as a selector against the registry; foreign bucket → 403', async () => {
    const known = await worker.fetch(new Request('http://render:3000/known', { headers: { 'x-mosetta-provider': origin } }));
    expect((await known.text()).startsWith('echo:'), 'registered bucket in the header → served').toBe(true);
    const foreign = await worker.fetch(new Request('http://render:3000/known', { headers: { 'x-mosetta-provider': 'http://evil.example/' } }));
    expect(foreign.status, 'unregistered bucket → refused (no fetch, no execution)').toBe(403);
  });

  it('caches a live page under the site\'s set and the content generation; previews and POSTs pass; a deploy is a new key', async () => {
    const store = new Map();
    const cache = {
      async match(req) { return store.get(new URL(req.url).toString())?.clone(); },
      async put(req, res) { store.set(new URL(req.url).toString(), res); },
    };
    const cachedLoader = fakeLoader();
    const cached = new FactoryGate(cachedLoader, origin, undefined, null, cache);
    const hit = (p, init) => cached.fetch(new Request(`http://render:3000${p}`, init));
    const settle = () => new Promise((r) => setTimeout(r, 10)); // put() is fire-and-forget
    state.generation = 'a';
    expect(await (await hit('/page')).text(), 'first request renders').toBe(`echo:${MAIN_ENGINE}:live:"g-a":hello:/page:`);
    await settle();
    const key = [...store.keys()].find((k) => k.includes('__mosetta_rev='));
    expect(key, 'the key carries the site and the content generation').toMatch(/__mosetta_rev=site%3Ax%401\.0\.0%2Fmain%2Fssr%3A[a-z0-9]+%40.+%40%22g-a%22/);
    expect(store.get(key).headers.get('cache-control')).toContain('max-age=600');
    state.engine = state.engine.replace("const TAG = 'echo'", "const TAG = 'fresh'");
    const served = await hit('/page');
    expect(await served.text(), 'served from the cache').toBe(`echo:${MAIN_ENGINE}:live:"g-a":hello:/page:`);
    expect(served.headers.get('cache-control'), 'a reader never gets the edge\'s own freshness').toBeNull();
    const before = sites(cachedLoader.log).length;
    state.generation = 'b';
    expect(await (await hit('/page')).text(), 'a publish (a new marker) is a new key, told to the same site').toBe(`echo:${MAIN_ENGINE}:live:"g-b":hello:/page:`);
    expect(sites(cachedLoader.log), 'the site lives on: it is named by its code and set, not by the content').toHaveLength(before);
    // the site's icon is part of the render: a page kept under one icon never answers for another
    await settle();
    const underB = () => [...store.keys()].filter((k) => k.includes('%22g-b%22'));
    expect(underB()).toHaveLength(1);
    await (await hit('/page', { headers: { 'x-mosetta-site-icon': 'https://cdn.example/icons/a.svg' } })).text();
    await settle();
    expect(underB(), 'another icon, another key').toHaveLength(2);
    await (await hit('/page', { headers: { 'x-mosetta-site-icon': 'https://cdn.example/icons/a.svg' } })).text();
    await settle();
    expect(underB(), 'the same icon, the same key').toHaveLength(2);
    state.version = String(Number(state.version) + 1);
    state.engine = state.engine.replace("const TAG = 'fresh'", "const TAG = 'deployed'");
    expect(await (await hit('/page')).text(), 'a deploy of the code is a new key').toBe(`deployed:${MAIN_ENGINE}:live:"g-b":hello:/page:`);
    expect(await (await hit('/page?previewToken=home.draft-one1')).text(), 'a preview renders').toMatch(/:preview:/);
    expect(await (await hit('/page', { method: 'POST', body: 'B' })).text(), 'a POST renders').toMatch(/:B$/);
    await settle();
    expect([...store.keys()].some((k) => k.includes('site-preview')), 'no preview is kept').toBe(false);
    state.engine = state.engine.replace("const TAG = 'deployed'", "const TAG = 'echo'");
    state.generation = null;
  });

  it('serves language variants and revalidation on every request and respects the shared freshness budget', async () => {
    state.generation = 'http-policy';
    const store = new Map();
    const cache = { match: async (req) => store.get(req.url)?.clone(), put: async (req, res) => { store.set(req.url, res); } };
    const gate = new FactoryGate(fakeLoader(), origin, undefined, null, cache);
    const get = async (path, headers) => (await gate.fetch(new Request('http://render:3000' + path, { headers }))).text();
    try {
      expect(await get('/locale', { 'accept-language': 'en' })).toBe('en');
      expect(await get('/locale', { 'accept-language': 'fr' })).toBe('fr');
      expect(await get('/validated')).not.toBe(await get('/validated'));
      await get('/short');
      const stored = [...store].find(([url]) => new URL(url).pathname === '/short');
      expect(stored?.[1].headers.get('cache-control')).toBe('public, max-age=4');
      expect([...store.keys()].some((url) => /\/(?:locale|validated)\?/.test(url))).toBe(false);
    } finally { state.generation = null; }
  });

  it('the site\'s own icon: its content says which, the site serves it at /favicon.ico and its pages are rendered wearing it — read once a generation', async () => {
    const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#123"/></svg>';
    const store = new Map();
    const cache = {
      async match(req) { return store.get(new URL(req.url).toString())?.clone(); },
      async put(req, res) { store.set(new URL(req.url).toString(), res); },
    };
    const gate = new FactoryGate(fakeLoader(), origin, undefined, null, cache);
    const hit = (p, init) => gate.fetch(new Request(`http://render:3000${p}`, init));
    const settle = () => new Promise((r) => setTimeout(r, 10));
    const ICON = '/__mosetta_s3__/content/icon.json';
    state.generation = 'i1';
    state.icon = null;
    // none of its own: the host's default (the header only a host sets), else nothing here
    expect((await hit('/favicon.ico')).status, 'no icon, no default').toBe(404);
    const fallback = await hit('/favicon.ico', { headers: { 'x-mosetta-site-icon': `data:image/svg+xml,${encodeURIComponent(SVG)}` } });
    expect([fallback.status, fallback.headers.get('content-type'), await fallback.text()]).toEqual([200, 'image/svg+xml', SVG]);
    const elsewhere = await hit('/favicon.ico', { headers: { 'x-mosetta-site-icon': 'https://cdn.example/icons/host.png' } });
    expect([elsewhere.status, elsewhere.headers.get('location')]).toEqual([302, 'https://cdn.example/icons/host.png']);
    await (await hit('/page')).text();
    await settle();
    const before = [...store.keys()].filter((k) => k.includes('%22g-i1%22')).length;

    // its own: an SVG kept in its content, served as it is — made safe again on the way out
    state.icon = { pointer: { tag: '0123456789ab', type: 'image/svg+xml' }, pictures: { '0123456789ab': { type: 'image/svg+xml', svg: SVG }, 'ffffffffffff': { type: 'image/png', base64: Buffer.from([137, 80, 78, 71]).toString('base64') } } };
    state.generation = 'i2';
    state.manifestFullReads = 0;
    const named = await hit('/favicon.ico?i=0123456789ab', { headers: { 'x-mosetta-site-icon': 'https://cdn.example/icons/host.png' } });
    expect([named.status, named.headers.get('content-type'), await named.text()], 'its own, not the host\'s default').toEqual([200, 'image/svg+xml', SVG]);
    expect(named.headers.get('cache-control'), 'an address that names the picture may be kept — within what a browser may keep of a host').toBe('public, max-age=172800, immutable');
    expect(named.headers.get('content-security-policy')).toContain("default-src 'none'");
    const afterFirst = state.manifestFullReads;
    const plain = await hit('/favicon.ico');
    expect([plain.status, plain.headers.get('cache-control'), await plain.text()], 'asked by a browser on its own').toEqual([200, 'public, max-age=3600', SVG]);
    expect((await hit('/favicon.ico', { method: 'HEAD' })).headers.get('content-type')).toBe('image/svg+xml');
    await (await hit('/page')).text();
    await (await hit('/page')).text();
    await settle();
    expect(state.manifestFullReads, 'manifest (with icon) not re-read in full within the same generation').toBe(afterFirst);
    const underI2 = [...store.keys()].filter((k) => k.includes('%22g-i2%22'));
    expect(underI2, 'the page kept under the icon it was rendered with').toHaveLength(1);
    expect(before).toBe(1);

    // another picture, a new generation: its bytes as they were kept
    state.icon.pointer = { tag: 'ffffffffffff', type: 'image/png' };
    state.generation = 'i3';
    const png = await hit('/favicon.ico?i=ffffffffffff');
    expect([png.status, png.headers.get('content-type'), [...new Uint8Array(await png.arrayBuffer())]]).toEqual([200, 'image/png', [137, 80, 78, 71]]);
    // a pointer whose picture is gone: the host's default again
    state.icon.pointer = { tag: 'aaaaaaaaaaaa', type: 'image/png' };
    state.generation = 'i4';
    expect((await hit('/favicon.ico')).status).toBe(404);
    state.icon = null;
    state.generation = null;
  });

  // an in-memory edge cache, as the Cache API keys it: by the request's URL
  const edgeCache = () => {
    const store = new Map();
    return {
      store,
      async match(req) { return store.get(new URL(req.url).toString())?.clone(); },
      async put(req, res) { store.set(new URL(req.url).toString(), res); },
    };
  };
  const settled = () => new Promise((r) => setTimeout(r, 10)); // put() is fire-and-forget

  it('a page\'s address is normalized: the tags off, the rest sorted — one render, one kept copy; a project lists its own', async () => {
    const cache = edgeCache();
    const w = new FactoryGate(fakeLoader(), origin, undefined, null, cache);
    const hit = async (p) => (await w.fetch(new Request(`http://render:3000${p}`))).text();
    state.generation = 'q';
    expect(await hit('/query?utm_source=tg&b=2&a=1'), 'the site renders the normalized address').toBe('search=?a=1&b=2|n=1');
    await settled();
    expect(await hit('/query?a=1&fbclid=x&b=2'), 'another tag, another order: the kept copy').toBe('search=?a=1&b=2|n=1');
    expect([...cache.store.keys()].every((k) => !k.includes('utm_') && !k.includes('fbclid')), 'no tag in any key').toBe(true);
    // the project's own list replaces the defaults — read once per content generation
    state.config = { cache: { ignoreQuery: ['ref', 'previewToken'] } };
    expect(await hit('/query?ref=x&utm_source=tg'), 'the old generation keeps the old list').toBe('search=?ref=x|n=2');
    state.generation = 'q2';
    expect(await hit('/query?ref=x&utm_source=tg'), 'a new generation reads the config anew').toBe('search=?utm_source=tg|n=3');
    expect(await hit('/x?previewToken=home.draft-one1'), 'the platform\'s own parameters stay, whatever a project lists').toMatch(/:preview:/);
    expect(await hit('/query?__mosetta_rev=forged'), 'the runner\'s key parameter is nobody\'s to send').toBe('search=|n=4');
    state.config = null;
    state.generation = null;
  });

  it('a hand-over is kept at the edge: a fresh instance finds the engine there and the render under it, waking no site', async () => {
    const cache = edgeCache();
    const instance = () => {
      const log = fakeLoader();
      return { log, w: new FactoryGate(log, origin, undefined, null, cache) };
    };
    const side = async (w) => (await w.fetch(new Request('http://render:3000/side'))).text();
    state.generation = 'h';
    const first = instance();
    expect(await side(first.w), 'the main site hands the page over').toBe(`other:${OTHER_ENGINE}:${OTHER_ENGINE}`);
    await settled();
    const wordKey = [...cache.store.keys()].find((k) => k.includes(encodeURIComponent(`site:${MAIN_ENGINE}:`)));
    expect(wordKey, 'the word is kept under the main site\'s key').toBeTruthy();
    expect(cache.store.get(wordKey).headers.get('x-mosetta-site-engine')).toBe(OTHER_ENGINE);

    const fresh = instance(); // another Worker instance: nothing remembered
    expect(await side(fresh.w), 'the kept render').toBe(`other:${OTHER_ENGINE}:${OTHER_ENGINE}`);
    expect(sites(fresh.log.log), 'no site woken at all').toEqual([]);

    cache.store.delete(wordKey); // a word that aged out before the render did
    const third = instance();
    expect(await side(third.w)).toBe(`other:${OTHER_ENGINE}:${OTHER_ENGINE}`);
    const woken = sites(third.log.log);
    expect(woken.some((n) => n.includes(`:site:${MAIN_ENGINE}:`)), 'the main site hands over again').toBe(true);
    expect(woken.some((n) => n.includes(`:site:${OTHER_ENGINE}:`)), 'but the other engine\'s render is taken from the edge').toBe(false);
    state.generation = null;
  });

  it('the catalog rides into a site as a module beside the code, not in its env', async () => {
    const res = await (await call('/catalog')).json();
    expect(res.inEnv, 'the env carries no catalog — it is capped at 1 MiB').toBe(false);
    expect(res.module).toBe('catalog.js');
    expect(res.ids, 'the whole catalog snapshot, importable').toEqual([HELLO, EXTRA]);
    expect(res.composed, 'the composed ids name blocks only — not the glue, the engine or the catalog').toEqual([HELLO]);
  });

  it('a store that fails is not kept as the truth: the catalog and the roots are read again', async () => {
    const fresh = new FactoryGate(fakeLoader(), origin);
    const hit = (w, p) => w.fetch(new Request(`http://render:3000${p}`));
    try {
      // the manifest fails with nothing read before: a 503 for this request, and nothing kept
      state.fail['/__mosetta_s3__/content/manifest.json'] = 1;
      expect((await hit(fresh, '/r1')).status).toBe(503);
      expect(await (await hit(fresh, '/r2')).text(), 'the next request reads again').toMatch(/^echo:.*:hello:\/r2:$/);
      // manifest read for one generation, then the store fails under the next: the previous one serves
      const kept = new FactoryGate(fakeLoader(), origin, undefined, null, edgeCache());
      state.generation = 'rf1';
      expect((await hit(kept, '/r3')).status).toBe(200);
      state.generation = 'rf2';
      state.fail['/__mosetta_s3__/content/manifest.json'] = 1;
      expect((await hit(kept, '/r4')).status, 'the previous roots serve').toBe(200);
      // the catalog fails under a new code epoch: the previous snapshot serves, nothing is kept
      state.generation = null;
      const indexPath = `/${STORE_INDEX_KEY}`;
      const before = state.hits[indexPath] ?? 0;
      state.catalog = `${state.catalog}x`;
      state.fail[indexPath] = 1;
      expect((await hit(fresh, '/c1')).status).toBe(200);
      expect(await (await hit(fresh, '/c2')).text(), 'read again — hello is in the set').toMatch(/:hello:\/c2:$/);
      expect((state.hits[indexPath] ?? 0) - before, 'the failed read was not kept').toBeGreaterThanOrEqual(2);
    } finally {
      state.fail = {};
      state.generation = null;
      state.roots = ROOTS;
    }
  });

  it('concurrent cold requests share ONE composition', async () => {
    const fresh = new FactoryGate(fakeLoader(), origin);
    const engine = '/private/x@1.0.0/main/main.ssr.mjs';
    const before = state.hits[engine] ?? 0;
    const answers = await Promise.all(Array.from({ length: 6 }, (_, i) => fresh.fetch(new Request(`http://render:3000/same${i}`))));
    expect(answers.every((r) => r.status === 200)).toBe(true);
    expect((state.hits[engine] ?? 0) - before, 'the engine fetched once for six requests').toBe(1);
  });

  it('a degraded render and a private one are served, never kept at the edge; the marker stays inside', async () => {
    const cache = edgeCache();
    const w = new FactoryGate(fakeLoader(), origin, undefined, null, cache);
    state.generation = 'dg';
    const first = await w.fetch(new Request('http://render:3000/degraded'));
    expect(first.headers.has('x-mosetta-degraded'), 'the runner keeps its marker to itself').toBe(false);
    const a = await first.text();
    await settled();
    expect(await (await w.fetch(new Request('http://render:3000/degraded'))).text(), 'rendered again, not served from the edge').not.toBe(a);
    const p1 = await (await w.fetch(new Request('http://render:3000/personal'))).text();
    await settled();
    expect(await (await w.fetch(new Request('http://render:3000/personal'))).text()).not.toBe(p1);
    expect([...cache.store.keys()].filter((k) => k.includes('degraded') || k.includes('personal')), 'nothing of them at the edge').toEqual([]);
    state.generation = null;
  });

  it('without a content generation nothing is kept at the edge', async () => {
    const cache = edgeCache();
    const w = new FactoryGate(fakeLoader(), origin, undefined, null, cache);
    state.generation = null;
    await (await w.fetch(new Request('http://render:3000/nogen'))).text();
    await settled();
    expect([...cache.store.keys()].filter((k) => k.includes('__mosetta_rev')), 'no page kept (artifacts may be)').toEqual([]);
  });

  it('a public block is read at its content-addressed address and checked against the catalog', async () => {
    const { createHash } = await import('node:crypto');
    const sri = (code) => `sha256-${createHash('sha256').update(code).digest('base64')}`;
    state.helloIntegrity = sri(state.helloCode);
    state.catalog = `${state.catalog}i`;
    await new Promise((r) => setTimeout(r, 5));
    const w = new FactoryGate(fakeLoader(), origin);
    expect(await (await w.fetch(new Request('http://render:3000/sri1'))).text(), 'the right bytes: in the set').toMatch(/:hello:\/sri1:$/);
    expect(Object.keys(state.hits).some((k) => k.includes('x@1.0.0/hello/hello.component.js?v=')), 'read at the browser\'s address (?v=)').toBe(true);
    // the store serves other bytes than the catalog names: the block leaves the set, the site stands
    state.helloCode = "export default 'tampered';";
    state.catalog = `${state.catalog}j`;
    await new Promise((r) => setTimeout(r, 5));
    const v = new FactoryGate(fakeLoader(), origin);
    const res = await v.fetch(new Request('http://render:3000/sri2'));
    expect(res.status).toBe(200);
    expect(await res.text(), 'not what the catalog names: left out').toMatch(/:no-hello:\/sri2:$/);
    state.helloCode = "export default 'hello';";
    state.helloIntegrity = null;
    state.catalog = `${state.catalog}k`;
  });

  it('a site\'s answer to the runner is read no further than its bound', async () => {
    const res = await call('/bigrefs');
    expect(res.status).toBe(502);
    expect(await res.text()).toMatch(/bad recompose request \(answer (of \d+ bytes >|over) 65536/);
  });

  it('no answer leaves keepable by a browser for longer than two days, whatever the site said', async () => {
    const res = await call('/forever');
    expect(await res.text(), 'bounded, not refused').toBe('kept');
    expect(res.headers.get('cache-control')).toBe('public, max-age=172800, immutable');
  });

  it('answers can-not-serve: no provider → 502; no Worker Loader → 501', async () => {
    const bare = new FactoryGate(loader, '');
    expect((await bare.fetch(new Request('http://x/r'))).status).toBe(502);
    const noLoader = new FactoryGate(null, origin);
    expect((await noLoader.fetch(new Request('http://x/r'))).status).toBe(501);
  });

  it('no key enters any isolate: managed writes need Root and only an admitted preview reads its draft', async () => {
    const SECRET = { accessKeyId: 'AKIA-RUNNER-TEST', secretAccessKey: 'runner-secret-value' };
    const registry = [
      { name: 'content', store: 'content', intent: 'read-write', connector: { transport: 's3', endpoint: `${origin}__mosetta_s3__/`, bucket: 'content', credentials: SECRET } },
      { name: 'code', store: 'public-code', intent: 'read', connector: { transport: 'web', url: origin } },
      { name: 'code', store: 'private-code', intent: 'read', connector: { transport: 'web', url: `${origin}private/` } },
    ];
    const keyedLoader = fakeLoader();
    const keyed = new FactoryGate(keyedLoader, origin, undefined, registry);
    const hit = async (p, init, grant) => (await keyed.fetch(new Request(`http://render:3000${p}`, init), undefined, grant)).json();

    expect(await hit(`/api/server-action/${ACTION}/save`, { method: 'POST', body: 'x' }), 'a configured write mode cannot bypass the managed Root executor')
      .toEqual({ intent: 'read-write', write: 'refused: Managed writes require a typed Root executor', read: 404, body: 'x' });
    const site = await hit('/grants');
    expect(site.intent, 'the site reads').toBe('read');
    expect(site.draft, 'the published only: hidden drafts read like missing resources').toBe('status 404');
    expect(site.write, 'and writes nothing').toMatch(/^refused: .*read-only/);
    const unverified = await hit('/grants?previewToken=home.draft-one1');
    expect(unverified.draft, 'a selector alone grants no private read').toBe('status 404');
    const preview = await hit('/grants?previewToken=home.draft-one1', undefined, previewGrant);
    expect(preview.draft, 'the admitted preview reads its exact draft').toBe('status 200');
    expect(preview.write, 'and writes nothing either').toMatch(/^refused: .*read-only/);
    for (const [name, env] of keyedLoader.envs) {
      const wire = JSON.stringify(env);
      expect(wire, `${name}: no key id`).not.toContain(SECRET.accessKeyId);
      expect(wire, `${name}: no secret`).not.toContain(SECRET.secretAccessKey);
      expect(wire, `${name}: not even the store's address`).not.toContain('__mosetta_s3__');
    }
  });

  it('strips all cookies and custom headers on public pages while private previews keep project cookies and drop boundary cookies', async () => {
    const pubRes = await call('/headers', { headers: {
      cookie: 'theme=dark; mosetta-session=platform-wide-token; cart=1',
      'x-test-identity': 'stripped-on-public',
      'x-mosetta-recomposed': '1',
      'x-mosetta-site-engine': OTHER_ENGINE,
      'x-mosetta-content-generation': '"forged"',
    } });
    expect(await pubRes.json()).toEqual({ cookie: null, identity: null, recomposed: null, engine: null, generation: null });
    const privRes = await call('/headers?previewToken=home.draft-one1', { headers: {
      cookie: 'theme=dark; mosetta-session=platform-wide-token; cart=1',
      'x-test-identity': 'kept',
      'x-mosetta-recomposed': '1',
      'x-mosetta-site-engine': OTHER_ENGINE,
      'x-mosetta-content-generation': '"forged"',
    } });
    expect(privRes.headers.get('cache-control')).toBe('private, no-store');
    expect(await privRes.json()).toEqual({ cookie: 'theme=dark; cart=1', identity: 'kept', recomposed: null, engine: null, generation: null });
    const alone = await call('/headers?previewToken=home.draft-one1', { headers: { cookie: 'mosetta-session=platform-wide-token' } });
    expect((await alone.json()).cookie, 'nothing left: no cookie header at all').toBeNull();
  });

  it('an isolate cannot set the session cookie; its own cookies go out', async () => {
    const res = await call('/headers');
    expect(res.headers.getSetCookie()).toEqual(['theme=dark; Path=/']);
  });

  it('two projects on one host never share an isolate: the scope is part of every isolate name', async () => {
    const shared = fakeLoader();
    const a = new FactoryGate(shared, origin, undefined, null, null, 'project-a');
    const b = new FactoryGate(shared, origin, undefined, null, null, 'project-b');
    await a.fetch(new Request('http://render:3000/x'));
    await b.fetch(new Request('http://render:3000/x'));
    const names = sites(shared.log);
    expect(names, 'a site per project').toHaveLength(2);
    expect(names.some((n) => n.includes('project-a')) && names.some((n) => n.includes('project-b'))).toBe(true);
  });

  it('caches public HTML on VPS disk via FsResponseCache, serves 304 without disk/worker, invalidates on publish, and bypasses private routes', async () => {
    const bundledCache = await esbuild.build({
      entryPoints: [path.resolve(here, '..', '..', 'vps', 'src', 'fsResponseCache.ts')],
      bundle: true, format: 'esm', platform: 'node', target: 'es2022', external: ['node:*'], write: false, logLevel: 'silent',
    });
    const { FsResponseCache } = await importCode(bundledCache.outputFiles[0].text);
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-gate-fscache-'));
    try {
      const fsCache = new FsResponseCache({ dir: cacheDir, maxBytes: 4 * 1024 * 1024 });
      state.generation = 'vps-html-1';
      state.routes = [
        { pattern: '/html-pub', name: 'htmlPub', rev: 1, blob: 'pages/htmlPub/versions/1.json' },
        { pattern: '/html-priv', name: 'htmlPriv', rev: 1, blob: 'pages/htmlPriv/versions/1.json', private: true },
      ];
      const gate1 = new FactoryGate(fakeLoader(), origin, undefined, null, fsCache);
      const r1 = await gate1.fetch(new Request('http://render:3000/html-pub', {
        headers: { cookie: '_ga=GA1.1.1; _fbp=fb.1.2; session=leak', authorization: 'Bearer tok', 'x-custom': 'no' },
      }));
      expect(r1.status).toBe(200);
      expect(r1.headers.get('cache-control')).toBe('private, no-cache');
      const etag1 = r1.headers.get('etag');
      expect(etag1).toMatch(/^W\/"[a-f0-9]{24}"$/);
      const body1 = await r1.text();
      expect(body1).toContain('cookie=null|custom=null|auth=null');
      await settled();

      // Fresh gate sharing the same FsResponseCache: disk hit, zero site isolates woken
      const freshLoader = fakeLoader();
      const gate2 = new FactoryGate(freshLoader, origin, undefined, null, fsCache);
      const r2 = await gate2.fetch(new Request('http://render:3000/html-pub', {
        headers: { cookie: '_ga=GA1.2.999; _fbp=fb.9.9', 'x-custom': 'different' },
      }));
      expect(r2.status).toBe(200);
      expect(r2.headers.get('etag')).toBe(etag1);
      expect(await r2.text()).toBe(body1);
      expect(sites(freshLoader.log), 'disk cache hit wakes zero site isolates').toEqual([]);
      expect(fsCache.stats().diskReads).toBe(1);

      // Conditional 304 answered from in-memory metadata: 0 body, 0 disk reads, 0 worker wakeups
      const diskReadsBefore304 = fsCache.stats().diskReads;
      const r304 = await gate2.fetch(new Request('http://render:3000/html-pub', {
        headers: { 'if-none-match': etag1, cookie: '_ga=other' },
      }));
      expect(r304.status).toBe(304);
      expect(r304.headers.get('etag')).toBe(etag1);
      expect(r304.headers.get('cache-control')).toBe('private, no-cache');
      expect(await r304.text()).toBe('');
      expect(fsCache.stats().diskReads, '304 does not touch disk').toBe(diskReadsBefore304);
      expect(sites(freshLoader.log), '304 wakes zero site isolates').toEqual([]);

      // Publish bumps generation -> new render & new ETag even when stale If-None-Match is sent
      state.generation = 'vps-html-2';
      const rAfterPublish = await gate2.fetch(new Request('http://render:3000/html-pub', {
        headers: { 'if-none-match': etag1 },
      }));
      expect(rAfterPublish.status).toBe(200);
      expect(rAfterPublish.headers.get('etag')).not.toBe(etag1);
      expect(await rAfterPublish.text()).toContain('gen="g-vps-html-2"');
      expect(sites(freshLoader.log), 'publish wakes the site isolate once').toHaveLength(1);

      // Private route (private: true in manifest.json): bypasses cache, forwards cookies & custom headers, private no-store
      const pAlice = await gate2.fetch(new Request('http://render:3000/html-priv', {
        headers: { cookie: 'app=alice; mosetta-session=stripme', authorization: 'Bearer a', 'x-custom': 'alice-hdr' },
      }));
      expect(pAlice.status).toBe(200);
      expect(pAlice.headers.get('cache-control')).toBe('private, no-store');
      expect(await pAlice.text()).toContain('cookie=app=alice|custom=alice-hdr|auth=Bearer a');

      const pBob = await gate2.fetch(new Request('http://render:3000/html-priv', {
        headers: { cookie: 'app=bob', authorization: 'Bearer b', 'x-custom': 'bob-hdr' },
      }));
      expect(pBob.headers.get('cache-control')).toBe('private, no-store');
      expect(await pBob.text()).toContain('cookie=app=bob|custom=bob-hdr|auth=Bearer b');

      // ServerAction POST from a public page still receives full app cookies & custom headers
      const actRes = await gate2.fetch(new Request(`http://render:3000/api/server-action/${ACTION}/save`, {
        method: 'POST',
        headers: { cookie: 'app=alice; mosetta-session=stripme', 'x-custom': 'act-hdr', 'x-action-echo': '1' },
        body: 'payload',
      }));
      expect(await actRes.json()).toMatchObject({ cookie: 'app=alice', custom: 'act-hdr', body: 'payload' });
    } finally {
      state.generation = null;
      state.routes = [];
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});
