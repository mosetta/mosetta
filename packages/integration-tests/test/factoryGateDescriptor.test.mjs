// The runner composes the isolate set FROM THE PRIVATE CATALOG —
// the descriptor next to the monolith gives delivery-integrity checking (SRI) and the asset list;
// wasm assets travel as declared modules (runtime compilation is forbidden in workerd). The catalog
// is also what may run at all: a server module it does not name is not the site's, and a site whose
// catalog was never read runs none. Private monoliths are reached through the server-action route
// (the runner dispatches by path).
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeWorkerLoader } from './fakeWorkerLoader.mjs';
import { STORE_INDEX_KEY, serveThreeTierCatalog } from './helpers/threeTierFixture.mjs';
import { writeTar } from '@mosetta/tar';

const here = path.dirname(fileURLToPath(import.meta.url));
const importCode = (code) =>
  import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);

const sri = (s) => `sha256-${crypto.createHash('sha256').update(s).digest('base64')}`;

const ID = 'x@1.0.0/ok/server';
const BAD = 'x@1.0.0/bad/server';
const GREEDY = 'x@1.0.0/greedy/server';
const monolith = 'export default { async fetch() { return new Response("ok-with-assets"); } };\n';
const wasmBytes = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]); // magic + version

const state = { aggregate: null };
// catalog: ok has the correct SRI + a wasm asset + a sourcemap (never shipped to the set);
// bad carries a deliberately foreign SRI
const descriptors = () => ({
  [ID]: { id: ID, reference: {}, assets: ['add.wasm', 'ok.server.mjs.map'], dependencies: [], integrity: sri(monolith) },
  [BAD]: { id: BAD, reference: {}, assets: [], dependencies: [], integrity: 'sha256-DEADBEEF' },
  [GREEDY]: { id: GREEDY, reference: {}, assets: [], dependencies: [] },
});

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

describe('the factory gate lays lines from the private tile host descriptor', () => {
  let server = null;
  let worker = null;
  let FactoryGate = null;
  let origin = '';
  const composed = []; // interception of compositions: what exactly the runner handed to the Worker Loader

  const call = (p) => worker.fetch(new Request(`http://render:3000${p}`));

  beforeAll(async () => {
    const bundled = await esbuild.build({
      entryPoints: [path.resolve(here, '..', '..', 'server', 'src', 'FactoryGate.ts')],
      bundle: true, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], target: 'es2022', write: false, logLevel: 'silent',
    });
    ({ FactoryGate } = await importCode(bundled.outputFiles[0].text));

    server = http.createServer((req, res) => {
      const p = new URL(req.url, 'http://x').pathname;
      if (p === `/private/${STORE_INDEX_KEY}` && state.aggregate !== null) {
        const body = state.aggregate;
        const etag = `"${crypto.createHash('sha1').update(body).digest('hex').slice(0, 16)}"`;
        if (req.headers['if-none-match'] === etag) return res.writeHead(304, { ETag: etag }).end();
        return res.writeHead(200, { ETag: etag }).end(body);
      }
      if (p.startsWith('/private/')) {
        // runner freshness EPOCH — the private index's ETag: the provider generation
        // comes from where it actually lives, not from the pages-collection version
        const privRel = p.slice('/private/'.length);
        if (serveThreeTierCatalog(req, res, privRel, 'priv-1', Object.values(descriptors()), { includeDeps: false })) {
          return undefined;
        }
      }
      if (p === '/private/x@1.0.0/ok/ok.server.mjs') return res.writeHead(200).end(monolith);
      if (p === '/private/x@1.0.0/ok/ok.server.json') return res.writeHead(200).end(JSON.stringify(descriptors()[ID]));
      if (p === '/private/x@1.0.0/ok/add.wasm') return res.writeHead(200).end(wasmBytes);
      if (p === '/private/x@1.0.0/ok/ok.server.mjs.map') return res.writeHead(200).end('{}');
      if (p === '/private/x@1.0.0/bad/bad.server.mjs') return res.writeHead(200).end(monolith);
      if (p === '/private/x@1.0.0/bad/bad.server.json') return res.writeHead(200).end(JSON.stringify(descriptors()[BAD]));
      if (p === '/private/x@1.0.0/greedy/greedy.server.mjs') return res.writeHead(200).end(greedy);
      res.writeHead(404).end('nope');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://127.0.0.1:${server.address().port}/`;

    const inner = fakeWorkerLoader();
    const loader = {
      get: (name, factory) => inner.get(name, async () => {
        const code = await factory();
        composed.push({ name, modules: code.modules });
        return code;
      }),
    };
    worker = new FactoryGate(loader, origin);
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
    expect(set.modules['ok.server.mjs.map'], 'the sourcemap never ships to the isolate set').toBe(undefined);
  });

  it('rejects a tampered monolith: SRI mismatch → 502, no isolate composed', async () => {
    const res = await call(`/api/server-action/${BAD}/run`);
    expect(res.status).toBe(502);
    expect((await res.json()).error.code).toBe('INTEGRITY_MISMATCH');
    expect(composed.some((c) => c.name.includes(`:sa:${BAD}`)), 'the corrupted monolith was not composed').toBe(false);
  });

  it('runs only what the catalog names: a module merely lying in the store is not found', async () => {
    const stray = 'x@1.0.0/stray/server';
    const res = await call(`/api/server-action/${stray}/run`);
    expect(res.status).toBe(404);
    expect((await res.json()).error).toEqual({ code: 'ARTIFACT_NOT_FOUND', name: stray });
  });

  it('a catalog that cannot be read: the one read before serves; never read — nothing runs (503)', async () => {
    // a broken aggregate (a new generation that does not parse)
    state.aggregate = '404-emulate';
    const res = await call(`/api/server-action/${ID}/run`);
    expect(await res.text(), 'the catalog read before still names the action').toBe('ok-with-assets');
    const fresh = await new FactoryGate(fakeWorkerLoader(), origin).fetch(new Request(`http://render:3000/api/server-action/${ID}/run`));
    expect(fresh.status).toBe(503);
    expect(fresh.headers.get('retry-after')).toBe('5');
    expect((await fresh.json()).error.code).toBe('CATALOG_UNREADABLE');
  });

  it('cuts greedy recomposition at hop = 1 (502, no third composition)', async () => {
    const res = await call(`/api/server-action/${GREEDY}/run`);
    expect(res.status).toBe(502);
    expect((await res.text()).includes('hop limit'), 'the reason is named: hop limit').toBe(true);
  });
});
