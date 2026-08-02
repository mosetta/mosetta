// The runner composes the isolate set FROM THE PRIVATE CATALOG —
// the descriptor next to the monolith gives delivery-integrity checking (SRI) and the asset list;
// wasm assets travel as declared modules (runtime compilation is forbidden in workerd). The
// well-known router is verified through the aggregate entry with a wellKnown pointer. A provider
// WITHOUT a catalog composes as before — the descriptor is optional.
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeWorkerLoader } from './fakeWorkerLoader.mjs';
import { writeTar } from '../../build/src/tar.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const importCode = (code) =>
  import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);

const sri = (s) => `sha256-${crypto.createHash('sha256').update(s).digest('base64')}`;

const ID = '_ns_x_t_server_n_ok_v_1';
const BAD = '_ns_x_t_server_n_bad_v_1';
const ROUTER_ID = '_ns_x_t_router_n_router_v_1';
const monolith = 'export default { async fetch() { return new Response("ok-with-assets"); } };\n';
const wasmBytes = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]); // magic + version

const state = {
  router: `export default {
    async fetch(request) {
      const url = new URL(request.url);
      const json = (v) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
      if (url.pathname === '/ok') return json({ v: 1, isolate: { cacheId: 'ok', modules: { 'module.js': { store: 'provider-private', path: 'modules/${ID}/${ID}.js' } } } });
      if (url.pathname === '/tampered') return json({ v: 1, isolate: { cacheId: 'bad', modules: { 'module.js': { store: 'provider-private', path: 'modules/${BAD}/${BAD}.js' } } } });
      if (url.pathname === '/rc') return json({ v: 1, isolate: { cacheId: 'rc', modules: { 'module.js': { store: 'provider-private', path: 'greedy.js' } } } });
      return json({ v: 1, respond: { status: 200, body: 'routed' } });
    },
  };`,
};
// catalog: ok has the correct SRI + a wasm asset + a sourcemap (never shipped to the set);
// bad carries a deliberately foreign SRI
const descriptors = () => ({
  [ID]: { id: ID, reference: {}, assets: ['add.wasm', `${ID}.js.map`], dependencies: [], integrity: sri(monolith) },
  [BAD]: { id: BAD, reference: {}, assets: [], dependencies: [], integrity: 'sha256-DEADBEEF' },
});
const aggregate = () => JSON.stringify([
  { id: ROUTER_ID, reference: {}, assets: [], dependencies: [], integrity: sri(state.router), wellKnown: 'defaultRouter.js' },
]);

// a monolith GREEDY for recompositions: it answers with the recompose header every time — the
// runner must cut it off at hop = 1 instead of composing a third isolate
const rcPayload = writeTar([
  { name: 'recompose.json', data: new TextEncoder().encode(JSON.stringify({ modules: [] })) },
]);
const greedy = `const PAYLOAD = new Uint8Array(${JSON.stringify([...rcPayload])});
export default {
  async fetch() {
    return new Response(PAYLOAD, { status: 200, headers: { 'x-distrojs-recompose': '1' } });
  },
};`;

describe('runner composition from the private catalog', () => {
  let server = null;
  let worker = null;
  const composed = []; // interception of compositions: what exactly the runner handed to the Worker Loader

  const call = (p) => worker.fetch(new Request(`http://render:3000${p}`));

  beforeAll(async () => {
    const bundled = await esbuild.build({
      entryPoints: [path.resolve(here, '..', '..', 'server', 'src', 'RenderWorker.ts')],
      bundle: true, format: 'esm', platform: 'neutral', target: 'es2022', write: false, logLevel: 'silent',
    });
    const { RenderWorker } = await importCode(bundled.outputFiles[0].text);

    server = http.createServer((req, res) => {
      const p = new URL(req.url, 'http://x').pathname;
      if (p === '/private/defaultRouter.js') return res.writeHead(200).end(state.router);
      if (p === '/private/modules.json') {
        // runner freshness EPOCH — the private aggregate's ETag: the provider generation
        // comes from where it actually lives, not from the pages-collection version
        const body = state.aggregate ?? aggregate();
        const etag = `"${crypto.createHash('sha1').update(body).digest('hex').slice(0, 16)}"`;
        if (req.headers['if-none-match'] === etag) return res.writeHead(304, { ETag: etag }).end();
        return res.writeHead(200, { ETag: etag }).end(body);
      }
      if (p === `/private/modules/${ID}/${ID}.js`) return res.writeHead(200).end(monolith);
      if (p === `/private/modules/${ID}/${ID}.json`) return res.writeHead(200).end(JSON.stringify(descriptors()[ID]));
      if (p === `/private/modules/${ID}/add.wasm`) return res.writeHead(200).end(wasmBytes);
      if (p === `/private/modules/${ID}/${ID}.js.map`) return res.writeHead(200).end('{}');
      if (p === `/private/modules/${BAD}/${BAD}.js`) return res.writeHead(200).end(monolith);
      if (p === `/private/modules/${BAD}/${BAD}.json`) return res.writeHead(200).end(JSON.stringify(descriptors()[BAD]));
      if (p === '/private/greedy.js') return res.writeHead(200).end(greedy);
      res.writeHead(404).end('nope');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${server.address().port}/`;

    const inner = fakeWorkerLoader();
    const loader = {
      get: (name, factory) => inner.get(name, async () => {
        const code = await factory();
        composed.push({ name, modules: code.modules });
        return code;
      }),
    };
    worker = new RenderWorker(loader, origin);
  }, 120_000);

  afterAll(() => {
    server?.close();
  });

  it('matches the descriptor: integrity ok, wasm as a declared module, map filtered out', async () => {
    const res = await call('/ok');
    expect(await res.text()).toBe('ok-with-assets');
    const set = composed.find((c) => c.name.includes(':ok'));
    expect(set, 'composition of the target isolate intercepted').toBeTruthy();
    expect(
      set.modules['add.wasm'] && !(typeof set.modules['add.wasm'] === 'string'),
      'the catalog wasm asset entered the set as a declared module',
    ).toBeTruthy();
    expect(Buffer.compare(Buffer.from(set.modules['add.wasm'].wasm), wasmBytes), 'wasm bytes arrived as-is').toBe(0);
    expect(set.modules[`${ID}.js.map`], 'the sourcemap never ships to the isolate set').toBe(undefined);
  });

  it('rejects a tampered monolith: SRI mismatch → 502, no isolate composed', async () => {
    const res = await call('/tampered');
    expect(res.status).toBe(502);
    expect((await res.json()).error.code).toBe('INTEGRITY_MISMATCH');
    expect(composed.some((c) => c.name.includes(':bad')), 'the corrupted monolith was not composed').toBe(false);
  });

  it('fails the well-known router when the aggregate integrity diverges', async () => {
    // the well-known router is verified through the aggregate entry: breaking the integrity kills
    // the router on the new epoch
    state.aggregate = JSON.stringify([
      { id: ROUTER_ID, reference: {}, assets: [], dependencies: [], integrity: 'sha256-WRONG', wellKnown: 'defaultRouter.js' },
    ]);
    const res = await call('/ok');
    expect(res.status).toBe(502);
    expect((await res.text()).includes('integrity'), 'the reason is named: integrity').toBe(true);
  });

  it('treats the catalog as optional: without it — the old composition, no checks', async () => {
    // emulate absence: serve a broken aggregate — describe() must back off silently
    state.aggregate = '404-emulate';
    const res = await call('/ok');
    expect(await res.text(), 'a broken/missing catalog does not block composition').toBe('ok-with-assets');
  });

  it('cuts greedy recomposition at hop = 1 (502, no third composition)', async () => {
    const res = await call('/rc');
    expect(res.status).toBe(502);
    expect((await res.text()).includes('hop limit'), 'the reason is named: hop limit').toBe(true);
  });
});
