import test from 'node:test';
import assert from 'node:assert/strict';
import { deployPalette } from '../fixtures/palette.mjs';

const origin = 'https://stress-perf-a-0123456789.mosetta.link';
const site = { subdomain: new URL(origin).hostname.split('.')[0], origin };
const response = data => ({ status: 200, ok: true, text: JSON.stringify(data) });

async function fixture(matrix = false, failures = []) {
  const editorVersion = '0.0.64-stage.20261227102300';
  const version = '0.0.1';
  let head = { snapshot: null, files: { 'package.json': JSON.stringify({
    name: site.subdomain, version, dependencies: { '@mosetta/server-action': '0.0.63', react: '19' },
  }) } };
  let published = false;
  const events = [];
  const state = { bad: false, other: false, events };
  const rpc = {
    initialize: async () => ({ isError: false }),
    async callTool(name, input) {
      assert.equal(input.site, site.subdomain);
      events.push(name);
      const reference = site.subdomain + '@0.0.1/perfCatalog/component';
      const parsed = {
        list_blocks: { blocks: [{ reference }, { reference: reference.replace('perfCatalog', 'perfSimple') }] },
        create_page: { draftId: 'draft', target: 'target' },
        publish_page: { ok: true },
      }[name];
      assert.ok(parsed);
      return { parsed };
    },
  };
  const row = id => ({
    id, catalog: state.other ? 'Catalog-B' : 'Catalog-A', price: 100 + id * 17 % 10000,
    name: (state.other ? 'Item-B-' : 'Item-A-') + id, stock: 999997, sold: state.bad ? 2 : 3,
  });
  const client = {
    target: { id: 'stage-vps', siteOrigin: () => origin, apiOrigin: 'https://api.mosetta.link' },
    myAccount: async () => ({ id: 'leased-owner' }),
    createMcpCaller: () => rpc,
    async request(url, init) {
      const endpoint = url.split('/').at(-1);
      const args = JSON.parse(init.body ?? '{}');
      if (endpoint === 'noOp') return response({ i: args.i });
      if (endpoint === 'point') return response({ dbMs: 1, product: row(1 + args.i % 4096) });
      if (url.startsWith(origin + '/simple')) {
        const query = new URL(url).searchParams.get('i');
        const text = '<h1>Simple-A-' + (query ?? 'cached') + '</h1><script>{"ssrRendered":true}</script>';
        return { text, status: 200, headers: state.headers, serverTiming: state.render ? 'cache;dur=0, render;dur=2' : 'cache;dur=1' };
      }
      if (args.write) {
        const server = args.write['tiles/perfCatalog/perfCatalog.server.ts'];
        assert.ok(server.includes('caller?.id === "leased-owner"'));
        assert.equal(server.includes('__LEASED_OWNER__'), false);
        assert.ok(server.includes("catalogToken, { readOnly: true, capabilities: ['database.read'] }"));
        assert.ok(server.includes("commandToken, { capabilities: ['database.write'] }"));
        if (matrix) assert.ok(args.write['tiles/perfSimple/perfSimple.server.ts'].includes(
          "point, { readOnly: true, capabilities: ['database.read'] }"));
        const { dependencies } = JSON.parse(args.write['package.json']);
        assert.deepEqual(dependencies, { '@mosetta/server-action': editorVersion, react: '19' });
        head = { snapshot: 1, base: null, files: { ...head.files, ...args.write } };
      }
      events.push(args.op || endpoint);
      if (endpoint === 'sources') return response(head);
      if (endpoint === 'released') return response({
        nextVersion: published ? '0.0.2' : version,
        released: published ? [site.subdomain + '@' + version + '/__palette__/distribution'] : [],
      });
      if (endpoint === 'check') assert.equal(args.snapshot, head.snapshot);
      if (endpoint === 'release') {
        assert.equal(args.snapshot, head.snapshot);
        const failure = failures.shift();
        if (!failure) return response({ ok: true, version });
        if (failure === 'published') published = true;
        if (failure === 'timeout' || failure === 'published') return { ok: false, status: 0, text: '' };
        const files = { ...head.files, 'pnpm-lock.yaml': 'generated' };
        if (failure === 'foreign') files['other.ts'] = 'changed';
        head = { snapshot: head.snapshot + 1, base: head.snapshot, files };
        return { ok: false, status: 409, text: JSON.stringify({ error: { code: failure === 'conflict' ? 'OTHER' : 'BASE_MOVED' } }) };
      }
      if (endpoint === 'listCatalog') {
        return response({ products: Array.from({ length: 20 }, (_, j) => row(1 + args.i % 32 + j * 32)), dbMs: 2 });
      }
      if (args.op === 'receipt') {
        const product = args.hot ? 1 : 1 + args.i % 4096;
        return response({ ok: true, dbMs: 3, lines: [product, product % 4096 + 1]
          .map((id, i) => ({ ...row(id), product: id, qty: i + 1 })) });
      }
      return response({ ok: true, dbMs: 1 });
    },
  };
  return { state, palette: await deployPalette({ client, site, token: 'test', marker: 'A', matrix, editorVersion }) };
}

test('the same catalog case verifies all categories, independent writes, contention and stock readback', async () => {
  const { state, palette } = await fixture();
  for (let i = 0; i < 32; i++) assert.ok((await palette.read(i)).ok);
  for (const hot of [false, true]) {
    const order = await palette.write(4095, { hot });
    assert.ok(order.ok);
    assert.equal(order.requests, 2);
    assert.equal(order.dbMs, 4);
    assert.deepEqual(state.events.slice(-2), ['order', 'receipt']);
  }
  state.bad = true;
  assert.equal((await palette.write(7)).ok, false);
  state.bad = false;
  state.other = true;
  assert.equal((await palette.read(4)).ok, false);
  assert.equal((await palette.write(5)).ok, false);
});

test('reject a palette setup for another installation', async () => {
  await assert.rejects(deployPalette({ client: { target: { id: 'stage-cf' } }, site, marker: 'A' }));
});

test('matrix requires independent cache and live SSR paths and checks the product from this site', async () => {
  const { state, palette } = await fixture(true);
  assert.equal(state.events.filter(name => name === 'publish_page').length, 2);
  assert.ok((await palette.noOp(17)).ok);
  assert.ok((await palette.point(4096)).ok);
  state.other = true;
  assert.equal((await palette.point(4096)).ok, false);
  assert.ok((await palette.cached(7)).ok);
  assert.equal((await palette.simple(7)).ok, false);
  state.render = true;
  assert.equal((await palette.cached(7)).ok, false);
  assert.ok((await palette.simple(7)).ok);
  state.headers = new Headers({ 'x-mosetta-edge-cache': 'HIT' });
  const cached = await palette.cached(7);
  assert.ok(cached.ok);
  assert.equal(cached.serverTiming, '');
  assert.equal((await palette.simple(7)).ok, false);
  state.render = false;
  state.headers.set('x-mosetta-edge-cache', 'MISS');
  assert.equal((await palette.cached(7)).ok, false);
});

test('reconcile a timed out release and recheck its lock-only settlement on BASE_MOVED', async () => {
  const { state } = await fixture(true, ['timeout', 'settled']);
  assert.equal(state.events.filter(e => e === 'release').length, 3);
  assert.equal(state.events.filter(e => e === 'check').length, 2);
});

test('a completed release with a lost response is not published twice', async () => {
  const { state } = await fixture(false, ['published']);
  assert.equal(state.events.filter(e => e === 'release').length, 1);
});

test('reject unrelated revisions, non-retryable conflicts and unconfirmed releases', async () => {
  await assert.rejects(fixture(false, ['foreign']), /sources changed/);
  await assert.rejects(fixture(false, ['conflict']), /HTTP 409/);
  await assert.rejects(fixture(false, ['timeout', 'timeout', 'timeout']), /Could not confirm/);
});
