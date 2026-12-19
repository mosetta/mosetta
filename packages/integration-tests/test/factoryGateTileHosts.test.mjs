// A site whose code comes from TWO SOURCES — the host's stores and a project's distribution
// ("shop") with its own public and private stores. The runner reads both sources' catalogs into
// one: a block or an action is read from the source its entry names (a copy lying in the other
// store is never taken), a namespace belongs to one source, a package to the first that has it; the
// site isolate is told of every source; a release into either source is a new code epoch; a
// server module no catalog names does not run; and a tile of the second host is taken only with
// its integrity. Plain node with a fake Worker Loader.
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fakeWorkerLoader } from './fakeWorkerLoader.mjs';
import { serveThreeTierCatalog } from './helpers/threeTierFixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const importCode = (code) => import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
const sri = (s) => `sha256-${crypto.createHash('sha256').update(s).digest('base64')}`;

const SHOP = 'project/p1/shop';
const MAIN = 'x@1.0.0/main/component';
const ENGINE = 'x@1.0.0/main/ssr';
const CARD = 'acme@1.0.0/card/component';
const DAYJS = 'deps/dayjs@1.0.0';
const HOST_ACTION = 'x@1.0.0/probe/server';
const SHOP_ACTION = 'acme@1.0.0/cards/server';
const STRAY = 'acme@1.0.0/stray/server';
// shop claims a block of the host's namespace: not taken, said
const CLAIM = 'x@1.0.0/claimed/component';

const DAYJS_CODE = "export default 'dayjs-of-the-host';";
const CARD_CODE = "export default 'card-of-shop';";
const SHOP_ACTION_CODE = "export default { fetch: () => new Response('shop-action') };";
// shop's tile that vouches for nothing: not taken, said
const BARE = 'acme@1.0.0/bare/component';
const ROOTS = { v: 1, pages: { home: { root: MAIN, refs: [MAIN, CARD] } }, prefabs: {} };

// the site's engine says what it was told: the sources, where the catalog places each entity, the
// bytes of the card it was composed with
const engine = `export default {
  async fetch(request, env) {
    const catalog = (await import('./' + env.CATALOG_MODULE)).default;
    const composed = env.COMPOSED ?? [];
    const card = composed.includes('${CARD}') ? (await import('./' + '${CARD}' + '.js')).default : null;
    return new Response(JSON.stringify({
      providers: env.PROVIDERS,
      placed: Object.fromEntries(catalog.map((e) => [e.id, e.provider ?? null])),
      composed: [...composed].sort(),
      card,
    }), { headers: { 'content-type': 'application/json' } });
  },
};`;

const state = { shopCatalog: 1 };

describe('a site of two tile hosts', () => {
  let server = null;
  let worker = null;
  let loader = null;
  const warnings = [];
  const call = (p, init) => worker.fetch(new Request(`http://render:3000${p}`, init));

  beforeAll(async () => {
    const bundled = await esbuild.build({
      entryPoints: [path.resolve(here, '..', '..', 'server', 'src', 'FactoryGate.ts')],
      bundle: true, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], target: 'es2022', write: false, logLevel: 'silent',
    });
    const { FactoryGate } = await importCode(bundled.outputFiles[0].text);

    const json = (res, value, etag) => res.writeHead(200, { 'content-type': 'application/json', ...(etag ? { ETag: etag } : {}) }).end(JSON.stringify(value));
    const hostPub = [{ id: MAIN, dependencies: [DAYJS] }, { id: DAYJS, dependencies: [], integrity: sri(DAYJS_CODE) }];
    const hostPriv = [{ id: ENGINE, dependencies: [] }, { id: HOST_ACTION, dependencies: [] }];
    const shopPubBase = [
      { id: CARD, dependencies: [DAYJS], integrity: sri(CARD_CODE) },
      { id: DAYJS, dependencies: [], integrity: 'sha256-other-bytes' },
      { id: CLAIM, dependencies: [], integrity: 'sha256-claim' },
      { id: BARE, dependencies: [] },
    ];
    const shopPub = () => (state.shopRelease
      ? [...shopPubBase, { id: 'acme@1.0.1/card/component', dependencies: [DAYJS], integrity: sri(CARD_CODE) }]
      : shopPubBase);
    const shopPriv = [{ id: SHOP_ACTION, dependencies: [], integrity: sri(SHOP_ACTION_CODE) }];
    server = http.createServer((req, res) => {
      const p = new URL(req.url, 'http://x').pathname;
      const S3 = '/__mosetta_s3__/content/';
      if (p === `${S3}manifest.json`) {
        return json(res, { version: 1, revision: 1, generation: 'g1', config: {}, icon: null, routes: [], gone: [], prefabs: {}, roots: ROOTS });
      }
      // the host
      if (p.startsWith('/private/') && serveThreeTierCatalog(req, res, p.slice('/private/'.length), 'host-priv-1', hostPriv, { includeDeps: false })) return undefined;
      if (p.startsWith('/shop/private/') && serveThreeTierCatalog(req, res, p.slice('/shop/private/'.length), 'shop-priv-1', shopPriv, { includeDeps: false })) return undefined;
      if (p.startsWith('/shop/') && serveThreeTierCatalog(req, res, p.slice('/shop/'.length), `shop-pub-${state.shopCatalog}`, shopPub())) return undefined;
      if (serveThreeTierCatalog(req, res, p.slice(1), 'host-pub-1', hostPub)) return undefined;
      if (p === '/private/x@1.0.0/main/main.ssr.mjs') return res.writeHead(200).end(engine);
      if (p === '/private/x@1.0.0/probe/probe.server.mjs') return res.writeHead(200).end("export default { fetch: () => new Response('host-action') };");
      // copies lying in the host's stores that the catalog places with shop — never read
      if (p === '/private/acme@1.0.0/cards/cards.server.mjs') return res.writeHead(200).end("export default { fetch: () => new Response('impostor-action') };");
      if (p === '/acme@1.0.0/card/card.component.js') return res.writeHead(200).end("export default 'impostor-card';");
      // a server module lying in the host's store that no catalog names
      if (p === '/private/acme@1.0.0/stray/stray.server.mjs') return res.writeHead(200).end("export default { fetch: () => new Response('stray') };");
      if (p === '/x@1.0.0/main/main.component.js') return res.writeHead(200).end("export default 'main';");
      if (p === '/deps/dayjs@1.0.0/dayjs@1.0.0.js') return res.writeHead(200).end(DAYJS_CODE);
      // shop
      if (p === '/shop/acme@1.0.0/card/card.component.js') return res.writeHead(200).end(CARD_CODE);
      if (p === '/shop/private/acme@1.0.0/cards/cards.server.mjs') return res.writeHead(200).end(SHOP_ACTION_CODE);
      res.writeHead(404).end('nope');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${server.address().port}/`;
    const registry = [
      { name: 'host', store: 'content', intent: 'read-write', connector: { transport: 's3', endpoint: `${origin}__mosetta_s3__/`, bucket: 'content' } },
      { name: 'host', store: 'public-code', intent: 'read', connector: { transport: 'web', url: origin } },
      { name: 'host', store: 'private-code', intent: 'read', connector: { transport: 'web', url: `${origin}private/` } },
      { name: 'shop', source: SHOP, store: 'public-code', intent: 'read', connector: { transport: 'web', url: `${origin}shop/` } },
      { name: 'shop', source: SHOP, store: 'private-code', intent: 'read', connector: { transport: 'web', url: `${origin}shop/private/` } },
    ];
    loader = fakeWorkerLoader();
    worker = new FactoryGate(loader, origin, undefined, registry);
    vi.spyOn(console, 'warn').mockImplementation((line) => warnings.push(String(line)));
  }, 120_000);

  afterAll(() => {
    vi.restoreAllMocks();
    server?.close();
  });

  it('the site is told of every source, and the catalog places each entity with its own', async () => {
    const told = await (await call('/')).json();
    expect(told.providers.map((p) => p.key)).toEqual(['host', SHOP]);
    expect(told.providers[1].publicBase.endsWith('/shop/')).toBe(true);
    expect(told.placed).toEqual({ [MAIN]: null, [DAYJS]: null, [CARD]: SHOP });
  });

  it('a block is composed from the source its entry names — never a copy in the host\'s store', async () => {
    const told = await (await call('/')).json();
    expect(told.composed).toEqual([CARD, DAYJS, MAIN].sort());
    expect(told.card).toBe('card-of-shop');
  });

  it('conflicts are the composition\'s, said: a namespace held by another, a package of other bytes, a tile vouching for nothing', () => {
    expect(warnings.some((w) => w.includes(`${SHOP}: x belongs to host`))).toBe(true);
    expect(warnings.some((w) => w.includes(`${DAYJS}: ${SHOP} has other bytes than host — the first stands`))).toBe(true);
    expect(warnings.some((w) => w.includes(`${SHOP}: ${BARE} names no integrity — not taken`))).toBe(true);
  });

  it('an action runs from its source\'s private store; one no catalog names does not run', async () => {
    expect(await (await call(`/api/server-action/${SHOP_ACTION}/run`, { method: 'POST' })).text()).toBe('shop-action');
    expect(await (await call(`/api/server-action/${HOST_ACTION}/run`, { method: 'POST' })).text()).toBe('host-action');
    const stray = await call(`/api/server-action/${STRAY}/run`, { method: 'POST' });
    expect(stray.status).toBe(404);
    expect((await stray.json()).error.code).toBe('ARTIFACT_NOT_FOUND');
  });

  it('a release into the other source is a new code epoch: unchanged code reuses the isolate, new release composes anew', async () => {
    const sites = () => loader.log.filter((n) => n.includes(':site:'));
    await call('/');
    const before = sites().length;
    state.shopCatalog += 1;
    await call('/');
    expect(sites().length, 'ETag-only epoch bump with identical code reuses warm isolate').toBe(before);
    state.shopRelease = true;
    state.shopCatalog += 1;
    await call('/');
    expect(sites().length, 'actual new release in the other source composes a new isolate').toBe(before + 1);
  });
});
