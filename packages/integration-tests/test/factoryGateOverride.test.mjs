// A LOOK WITH OVERRIDES: some blocks of a site taken from a DRAFT BUILD of its tile palette, for the
// request the host says so of. The draft lies in the palette's stores a folder down
// (`drafts/<n>/`); the runner lays over the palette only what the rules name — every side of the
// block and the packages it needs — and the site is told to lead those blocks to the draft's
// version. Without the host's word the site is as it is; a draft not there, or of a namespace that
// is none of the site's palettes, changes nothing; a look's isolate is not the live site's. A page
// DRAFT may name such blocks too (its `previewOverride`): its previews show them, beside the tab's own
// rules, with no word from the host. Plain node with a fake Worker Loader.
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeWorkerLoader } from './fakeWorkerLoader.mjs';
import { factoryPreviewGrant } from './harness/factoryPreview.mjs';
import { threeTierFiles } from './helpers/threeTierFixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const importCode = (code) => import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
const sri = (s) => `sha256-${crypto.createHash('sha256').update(s).digest('base64')}`;

const OVERRIDE = 'x-mosetta-preview-override';
const MAIN = 'x@1.0.0/main/component';
const ENGINE = 'x@1.0.0/main/ssr';
const CARD = 'acme@0.0.1/card/component';
const CARD_DRAFT = 'acme@0.0.2/card/component';
const BANNER_DRAFT = 'acme@0.0.2/banner/component';
const HELPER_DRAFT = 'deps/@acme/helper@0.0.2';
const ACTION = 'acme@0.0.1/card/server';
const ACTION_DRAFT = 'acme@0.0.2/card/server';
const ROOTS = { v: 1, pages: { home: { root: MAIN, refs: [MAIN, CARD] } }, prefabs: {} };
const pageDraft = (previewOverride) => ({ id: 'home', reference: MAIN, pattern: '/', children: [{ id: 'c', reference: CARD, children: [] }], ...(previewOverride ? { previewOverride } : {}) });

const CODE = {
  card: "export default 'card-released';",
  cardDraft: "export default 'card-of-draft-3';",
  bannerDraft: "export default 'banner-of-draft-3';",
  helperDraft: "export default 'helper';",
  action: "export default { fetch: () => new Response('action-released') };",
  actionDraft: "export default { fetch: () => new Response('action-of-draft-3') };",
};

// the site's engine says what it was told: the overrides, the sources, where each entity lies, what was composed
const engine = `export default {
  async fetch(request, env) {
    const catalog = (await import('./' + env.CATALOG_MODULE)).default;
    return new Response(JSON.stringify({
      overrides: env.OVERRIDES ?? null,
      providers: env.PROVIDERS.map((p) => p.key ?? null),
      bases: env.PROVIDERS.map((p) => p.publicBase),
      placed: Object.fromEntries(catalog.map((e) => [e.id, e.provider ?? null])),
      composed: [...(env.COMPOSED ?? [])].sort(),
    }), { headers: { 'content-type': 'application/json' } });
  },
};`;

describe('a look with draft blocks', () => {
  let server = null;
  let worker = null;
  let loader = null;
  const previews = new Map();
  const call = (p, override, init = {}) => {
    const request = new Request(`http://render:3000${p}`, { ...init, headers: { ...(override ? { [OVERRIDE]: override } : {}), ...(init.headers ?? {}) } });
    const selected = new URL(request.url).searchParams.get('previewToken')
      ?? new URLSearchParams(request.headers.get('x-mosetta-block-origin') ?? '').get('preview');
    return worker.fetch(request, undefined, previews.get(selected));
  };
  const look = async (override) => (await call('/', override)).json();

  beforeAll(async () => {
    const bundled = await esbuild.build({
      entryPoints: [path.resolve(here, '..', '..', 'server', 'src', 'FactoryGate.ts')],
      bundle: true, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], target: 'es2022', write: false, logLevel: 'silent',
    });
    const { FactoryGate } = await importCode(bundled.outputFiles[0].text);
    const json = (res, value, etag) => res.writeHead(200, { 'content-type': 'application/json', ...(etag ? { ETag: etag } : {}) }).end(JSON.stringify(value));
    const mountCatalog = (prefix, entities, options = {}) => Object.fromEntries(
      [...threeTierFiles(entities, options)].map(([k, v]) => [`${prefix}${k}`, JSON.parse(v)]),
    );
    const files = {
      ...mountCatalog('/', [{ id: MAIN, dependencies: [] }]),
      ...mountCatalog('/private/', [{ id: ENGINE, dependencies: [] }], { includeDeps: false }),
      '/private/x@1.0.0/main/main.ssr.mjs': engine,
      '/x@1.0.0/main/main.component.js': "export default 'main';",
      // the palette as released
      ...mountCatalog('/acme/', [{ id: CARD, dependencies: [], integrity: sri(CODE.card) }]),
      ...mountCatalog('/acme/private/', [{ id: ACTION, dependencies: [], integrity: sri(CODE.action) }], { includeDeps: false }),
      '/acme/acme@0.0.1/card/card.component.js': CODE.card,
      '/acme/private/acme@0.0.1/card/card.server.mjs': CODE.action,
      // its draft `pr-42-v3`: the card and a banner at the next version, a package of the palette's own
      '/acme/drafts/acme/pr-42-v3/manifest.json': {
        version: 1,
        pkg: 'acme',
        release: '0.0.2',
        entities: [
          { id: CARD_DRAFT, reference: { type: 'component' }, dependencies: [HELPER_DRAFT], integrity: sri(CODE.cardDraft) },
          { id: BANNER_DRAFT, reference: { type: 'component' }, dependencies: [], integrity: sri(CODE.bannerDraft) },
          { id: HELPER_DRAFT, reference: { type: 'package' }, dependencies: [], integrity: sri(CODE.helperDraft) },
          { id: 'acme@0.0.2/__palette__/distribution', reference: { type: 'distribution' } },
        ],
      },
      '/acme/private/drafts/acme/pr-42-v3/manifest.json': {
        version: 1,
        pkg: 'acme',
        release: '0.0.2',
        entities: [{ id: ACTION_DRAFT, dependencies: [], integrity: sri(CODE.actionDraft) }],
      },
      '/acme/drafts/acme/pr-42-v3/acme@0.0.2/card/card.component.js': CODE.cardDraft,
      '/acme/drafts/acme/pr-42-v3/acme@0.0.2/banner/banner.component.js': CODE.bannerDraft,
      '/acme/drafts/acme/pr-42-v3/deps/@acme/helper@0.0.2/helper@0.0.2.js': CODE.helperDraft,
      '/acme/private/drafts/acme/pr-42-v3/acme@0.0.2/card/card.server.mjs': CODE.actionDraft,
      // two drafts of the page: one takes the card from draft `pr-42-v3`, one names nothing
      '/__mosetta_s3__/content/pages/home/drafts/withdraft.json': pageDraft('acme.card:pr-42-v3'),
      '/__mosetta_s3__/content/pages/home/drafts/plaindraft.json': pageDraft(null),
    };
    server = http.createServer((req, res) => {
      const p = new URL(req.url, 'http://x').pathname;
      if (p === '/__mosetta_s3__/content/manifest.json') {
        return json(res, { version: 1, revision: 1, generation: 'g1', config: {}, icon: null, routes: [], gone: [], prefabs: {}, roots: ROOTS });
      }
      const file = files[p];
      if (file === undefined) return res.writeHead(404).end('nope');
      if (typeof file === 'string') return res.writeHead(200).end(file);
      return json(res, file, `"${crypto.createHash('sha1').update(p).digest('hex').slice(0, 8)}"`);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${server.address().port}/`;
    const registry = [
      { name: 'host', store: 'content', intent: 'read-write', connector: { transport: 's3', endpoint: `${origin}__mosetta_s3__/`, bucket: 'content' } },
      { name: 'host', store: 'public-code', intent: 'read', connector: { transport: 'web', url: origin } },
      { name: 'host', store: 'private-code', intent: 'read', connector: { transport: 'web', url: `${origin}private/` } },
      { name: 'acme', source: 'acme', store: 'public-code', intent: 'read', connector: { transport: 'web', url: `${origin}acme/` } },
      { name: 'acme', source: 'acme', store: 'private-code', intent: 'read', connector: { transport: 'web', url: `${origin}acme/private/` } },
    ];
    loader = fakeWorkerLoader();
    for (const selected of ['home.withdraft', 'home.plaindraft']) previews.set(selected, await factoryPreviewGrant(selected));
    worker = new FactoryGate(loader, origin, undefined, registry);
  }, 120_000);

  afterAll(() => server?.close());

  it('without the host\'s word the site is as it is', async () => {
    const told = await look(null);
    expect(told.overrides).toBeNull();
    expect(told.providers).toEqual(['host', 'acme']);
    expect(told.composed).toContain(CARD);
    expect(told.placed[CARD_DRAFT]).toBeUndefined();
  });

  it('a block overridden: its draft laid over the palette with what it needs, the site told to lead it there', async () => {
    const told = await look('acme.card:pr-42-v3');
    expect(told.overrides).toEqual({ 'acme/card': '0.0.2' });
    expect(told.providers).toEqual(['host', 'acme', 'acme/drafts/pr-42-v3']);
    expect(told.bases[2].endsWith('/acme/drafts/acme/pr-42-v3/')).toBe(true);
    expect(told.placed[CARD_DRAFT]).toBe('acme/drafts/pr-42-v3');
    expect(told.placed[HELPER_DRAFT], 'the package it needs comes along').toBe('acme/drafts/pr-42-v3');
    expect(told.placed[BANNER_DRAFT], 'a block not named stays out').toBeUndefined();
    expect(told.placed[CARD], 'the released one stays in the catalog').toBe('acme');
    expect(told.composed, 'the published page\'s card is composed at its draft').toContain(CARD_DRAFT);
    expect(told.composed).not.toContain(CARD);
  });

  it('a whole draft: every block of it', async () => {
    const told = await look('acme:pr-42-v3');
    expect(told.overrides).toEqual({ 'acme/card': '0.0.2', 'acme/banner': '0.0.2' });
    expect(told.placed[BANNER_DRAFT]).toBe('acme/drafts/pr-42-v3');
  });

  it('an overridden block\'s server side runs from the draft — for the look only', async () => {
    expect(await (await call(`/api/server-action/${ACTION_DRAFT}/run`, 'acme.card:pr-42-v3', { method: 'POST' })).text()).toBe('action-of-draft-3');
    const outside = await call(`/api/server-action/${ACTION_DRAFT}/run`, null, { method: 'POST' });
    expect(outside.status).toBe(404);
    expect(await (await call(`/api/server-action/${ACTION}/run`, 'acme.card:pr-42-v3', { method: 'POST' })).text(), 'the released one still answers').toBe('action-released');
  });

  it('a draft not there, or of no palette of the site, changes nothing', async () => {
    expect(await look('acme.card:pr-99-v1')).toMatchObject({ overrides: {}, providers: ['host', 'acme', 'acme/drafts/pr-99-v1'] });
    expect((await look('acme.card:pr-99-v1')).composed).toContain(CARD);
    expect(await look('other.card:pr-1-v1')).toMatchObject({ overrides: {}, providers: ['host', 'acme'] });
    expect(await look('acme.card:../bad'), 'not an override at all').toMatchObject({ overrides: null });
  });

  it('a look\'s isolate is not the live site\'s, nor another look\'s', async () => {
    await look(null);
    await look('acme.card:pr-42-v3');
    await look('acme:pr-42-v3');
    const names = new Set(loader.log.filter((n) => n.includes(':site:')));
    expect([...names].filter((n) => n.includes('+o:acme.card:pr-42-v3'))).toHaveLength(1);
    expect([...names].filter((n) => n.includes('+o:acme:pr-42-v3'))).toHaveLength(1);
    expect([...names].filter((n) => !n.includes('+o:')).length).toBeGreaterThanOrEqual(1);
  });

  it('a page draft\'s own blocks from drafts: its previews show them, with the tab\'s rules beside', async () => {
    const preview = async (token, override) => (await call(`/?previewToken=${token}`, override)).json();
    const told = await preview('home.withdraft', null);
    expect(told.overrides, 'no word from the host needed: the draft names them').toEqual({ 'acme/card': '0.0.2' });
    expect(told.placed[CARD_DRAFT]).toBe('acme/drafts/pr-42-v3');
    expect(told.placed[BANNER_DRAFT]).toBeUndefined();
    expect((await preview('home.withdraft', 'acme:pr-42-v3')).overrides, 'the tab adds its own').toEqual({ 'acme/card': '0.0.2', 'acme/banner': '0.0.2' });
    expect((await preview('home.plaindraft', null)).overrides).toBeNull();
    expect((await look(null)).overrides, 'the live site never').toBeNull();
  });

  it('an action called from such a preview runs the draft\'s server side', async () => {
    const from = (token) => ({ method: 'POST', headers: { 'x-mosetta-block-origin': `preview=${token}&node=c` } });
    expect(await (await call(`/api/server-action/${ACTION_DRAFT}/run`, null, from('home.withdraft'))).text()).toBe('action-of-draft-3');
    expect((await call(`/api/server-action/${ACTION_DRAFT}/run`, null, from('home.plaindraft'))).status).toBe(404);
  });
});
