// The runner composes the isolate set FROM THE PRIVATE CATALOG —
// the descriptor next to the monolith gives delivery-integrity checking (SRI) and the asset list;
// wasm assets travel as declared modules (runtime compilation is forbidden in workerd). A provider
// WITHOUT a catalog composes as before — the descriptor is optional. Private monoliths are
// reached through the server-action route (the runner dispatches by path — ADR-0053).
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeWorkerLoader } from './fakeWorkerLoader.mjs';
import { writeTar } from '@mosetta/tar';

const here = path.dirname(fileURLToPath(import.meta.url));
const importCode = (code) =>
  import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);

const sri = (s) => `sha256-${crypto.createHash('sha256').update(s).digest('base64')}`;

const ID = '_ns_x_t_server_n_ok_v_1';
const BAD = '_ns_x_t_server_n_bad_v_1';
const GREEDY = '_ns_x_t_server_n_greedy_v_1';
const OPEN = '_ns_x_t_server_n_open_v_1';
const monolith = 'export default { async fetch() { return new Response("ok-with-assets"); } };\n';
// a PUBLIC module: it answers visitors, and says what it was told about its caller
const openMonolith = 'export default { async fetch(request) { return new Response(`open:${request.headers.get("x-mosetta-visitor") ?? "-"}`); } };\n';
const wasmBytes = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]); // magic + version

const state = { aggregate: null };
// catalog: ok has the correct SRI + a wasm asset + a sourcemap (never shipped to the set);
// bad carries a deliberately foreign SRI
const descriptors = () => ({
  [ID]: { id: ID, reference: {}, assets: ['add.wasm', `${ID}.js.map`], dependencies: [], integrity: sri(monolith) },
  [BAD]: { id: BAD, reference: {}, assets: [], dependencies: [], integrity: 'sha256-DEADBEEF' },
  [OPEN]: { id: OPEN, reference: {}, assets: [], dependencies: [], integrity: sri(openMonolith), public: true },
});
const aggregate = () => JSON.stringify(Object.values(descriptors()));

// a monolith GREEDY for recompositions: it answers with the recompose header every time — the
// runner must cut it off at hop = 1 instead of composing a third isolate
const rcPayload = writeTar([
  { name: 'recompose.json', data: new TextEncoder().encode(JSON.stringify({ modules: [] })) },
]);
const greedy = `const PAYLOAD = new Uint8Array(${JSON.stringify([...rcPayload])});
export default {
  async fetch() {
    return new Response(PAYLOAD, { status: 200, headers: { 'x-mosetta-recompose': '1' } });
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
      if (p === `/private/modules/${GREEDY}/${GREEDY}.js`) return res.writeHead(200).end(greedy);
      if (p === `/private/modules/${OPEN}/${OPEN}.js`) return res.writeHead(200).end(openMonolith);
      if (p === `/private/modules/${OPEN}/${OPEN}.json`) return res.writeHead(200).end(JSON.stringify(descriptors()[OPEN]));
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
    const res = await call(`/api/server-action/${ID}/run`);
    expect(await res.text()).toBe('ok-with-assets');
    const set = composed.find((c) => c.name.includes(`:sa:${ID}`));
    expect(set, 'composition of the target isolate intercepted').toBeTruthy();
    expect(
      set.modules['add.wasm'] && !(typeof set.modules['add.wasm'] === 'string'),
      'the catalog wasm asset entered the set as a declared module',
    ).toBeTruthy();
    expect(Buffer.compare(Buffer.from(set.modules['add.wasm'].wasm), wasmBytes), 'wasm bytes arrived as-is').toBe(0);
    expect(set.modules[`${ID}.js.map`], 'the sourcemap never ships to the isolate set').toBe(undefined);
  });

  it('rejects a tampered monolith: SRI mismatch → 502, no isolate composed', async () => {
    const res = await call(`/api/server-action/${BAD}/run`);
    expect(res.status).toBe(502);
    expect((await res.json()).error.code).toBe('INTEGRITY_MISMATCH');
    expect(composed.some((c) => c.name.includes(`:sa:${BAD}`)), 'the corrupted monolith was not composed').toBe(false);
  });

  it('a visitor (the host\'s word) reaches a PUBLIC module only — the catalog says which; the word goes no further', async () => {
    const as = (visitor, id, init = {}) => worker.fetch(new Request(`http://render:3000/api/server-action/${id}/run`, { ...init, headers: { 'x-mosetta-visitor': visitor, ...init.headers } }));
    const anonymous = await as('anonymous', ID);
    expect(anonymous.status).toBe(401);
    expect((await anonymous.json()).error.code).toBe('SIGN_IN_REQUIRED');
    expect((await as('not-editor', ID)).status).toBe(403);
    expect(await (await as('anonymous', OPEN)).text(), 'the module never sees the host\'s word').toBe('open:-');
    expect((await as('anonymous', OPEN, { method: 'POST', body: 'x'.repeat(64 * 1024 + 1) })).status, 'a form, not an upload').toBe(413);
    expect(await (await call(`/api/server-action/${OPEN}/run`)).text(), 'an editor calls it as well').toBe('open:-');
    expect(await (await as('somebody', ID)).text(), 'a word the runner does not know is no visitor\'s').toBe('ok-with-assets');
  });

  it('treats the catalog as optional: without it — the old composition, no checks', async () => {
    // emulate absence: serve a broken aggregate — describe() must back off silently
    state.aggregate = '404-emulate';
    const res = await call(`/api/server-action/${ID}/run`);
    expect(await res.text(), 'a broken/missing catalog does not block composition').toBe('ok-with-assets');
    // ...but a visitor is let on by the catalog only: none to read, none let on
    const visitor = await worker.fetch(new Request(`http://render:3000/api/server-action/${OPEN}/run`, { headers: { 'x-mosetta-visitor': 'anonymous' } }));
    expect(visitor.status).toBe(401);
  });

  it('cuts greedy recomposition at hop = 1 (502, no third composition)', async () => {
    const res = await call(`/api/server-action/${GREEDY}/run`);
    expect(res.status).toBe(502);
    expect((await res.text()).includes('hop limit'), 'the reason is named: hop limit').toBe(true);
  });
});
