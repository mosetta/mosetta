// End-to-end integration test for ServerAction version lifecycle (PM-0089):
// latest-always-on, referenced legacy versions via manifest.json, draft preview exemption,
// explicit retire/restore via x-mosetta-retired-versions, host header spoofing strip,
// zero-read happy path, and external pinned palettes (PM-0009).
import { createHash } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { tileArtifactPath } from '@mosetta/core/naming';
import { fakeWorkerLoader as fakeLoader } from './fakeWorkerLoader.mjs';
import { factoryPreviewGrant } from './harness/factoryPreview.mjs';
import { serveThreeTierCatalog } from './helpers/threeTierFixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const importCode = (code) =>
  import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);

const ACT_V1 = '@acme/shop@1.0.0/orders/server';
const ACT_V2 = '@acme/shop@2.0.0/orders/server';
const COMP_V1 = '@acme/shop@1.0.0/orders/component';
const COMP_V2 = '@acme/shop@2.0.0/orders/component';
const EXT_ACT = '@ext/widget@1.0.0/ping/server';

const echoWorker = (version) => `export default {
  async fetch(request) {
    return new Response(JSON.stringify({
      version: ${JSON.stringify(version)},
      retiredHeader: request.headers.get('x-mosetta-retired-versions'),
    }), { headers: { 'content-type': 'application/json' } });
  },
};`;

const EXT_CODE = echoWorker('ext-1.0.0');
const EXT_INTEGRITY = `sha256-${createHash('sha256').update(EXT_CODE).digest('base64')}`;

describe('server action version lifecycle (integration)', () => {
  let server = null;
  let origin = '';
  let FactoryGate = null;
  let RETIRED_VERSIONS_HEADER = '';
  let withRetiredVersions = null;
  let stripHostRouting = null;

  const state = {
    generation: '1',
    roots: { v: 1, pages: { home: { root: COMP_V2, refs: [COMP_V2] } }, prefabs: {} },
    draftDoc: { id: 'root', reference: COMP_V2, children: [{ id: 'cart-node', reference: COMP_V1 }] },
    manifestReads: 0,
  };

  beforeAll(async () => {
    const [gateBundle, headersBundle, keeperBundle] = await Promise.all([
      esbuild.build({
        entryPoints: [path.resolve(here, '..', '..', 'server', 'src', 'FactoryGate.ts')],
        bundle: true, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], target: 'es2022', write: false, logLevel: 'silent',
      }),
      esbuild.build({
        entryPoints: [path.resolve(here, '..', '..', 'host-platform', 'src', 'host', 'hostHeaders.ts')],
        bundle: true, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], target: 'es2022', write: false, logLevel: 'silent',
      }),
      esbuild.build({
        entryPoints: [path.resolve(here, '..', '..', 'host-platform', 'src', 'host', 'gateKeeper.ts')],
        bundle: true, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], target: 'es2022', write: false, logLevel: 'silent',
      }),
    ]);
    ({ FactoryGate, RETIRED_VERSIONS_HEADER } = await importCode(gateBundle.outputFiles[0].text));
    ({ withRetiredVersions } = await importCode(headersBundle.outputFiles[0].text));
    ({ stripHostRouting } = await importCode(keeperBundle.outputFiles[0].text));

    server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://x');
      const p = url.pathname;
      const S3 = '/__mosetta_s3__/content/';

      if (p === `${S3}manifest.json`) {
        state.manifestReads += 1;
        const manifest = {
          version: 1,
          revision: 1,
          generation: state.generation,
          config: {},
          icon: null,
          routes: [],
          gone: [],
          prefabs: {},
          roots: state.roots,
        };
        return res.writeHead(200, { 'content-type': 'application/json', ETag: `"g-${state.generation}"` })
          .end(JSON.stringify(manifest));
      }
      if (p === `${S3}pages/home/drafts/draft-v1.json`) {
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(state.draftDoc));
      }
      if (p.startsWith('/private/')) {
        const rel = p.slice('/private/'.length);
        const priv = [
          { id: ACT_V1, dependencies: [] },
          { id: ACT_V2, dependencies: [] },
        ];
        if (serveThreeTierCatalog(req, res, rel, 'priv-1', priv, { includeDeps: false })) return undefined;
        if (rel === tileArtifactPath(ACT_V1)) return res.writeHead(200).end(echoWorker('1.0.0'));
        if (rel === tileArtifactPath(ACT_V2)) return res.writeHead(200).end(echoWorker('2.0.0'));
      }
      if (p.startsWith('/ext-private/')) {
        const rel = p.slice('/ext-private/'.length);
        const priv = [{ id: EXT_ACT, dependencies: [], integrity: EXT_INTEGRITY }];
        if (serveThreeTierCatalog(req, res, rel, 'ext-1', priv, { includeDeps: false })) return undefined;
        if (rel === tileArtifactPath(EXT_ACT)) return res.writeHead(200).end(EXT_CODE);
      }
      if (p.startsWith('/ext-public/')) {
        const rel = p.slice('/ext-public/'.length);
        if (serveThreeTierCatalog(req, res, rel, 'ext-pub-1', [], { includeDeps: false })) return undefined;
      }
      const pub = [
        { id: COMP_V1, dependencies: [] },
        { id: COMP_V2, dependencies: [] },
      ];
      if (serveThreeTierCatalog(req, res, p.slice(1), 'pub-1', pub)) return undefined;
      res.writeHead(404).end('nope');
    });

    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://127.0.0.1:${server.address().port}/`;
  }, 120_000);

  afterAll(() => {
    server?.close();
  });

  beforeEach(() => {
    state.generation = String(Number(state.generation) + 1);
    state.roots = { v: 1, pages: { home: { root: COMP_V2, refs: [COMP_V2] } }, prefabs: {} };
    state.draftDoc = { id: 'root', reference: COMP_V2, children: [{ id: 'cart-node', reference: COMP_V1 }] };
    state.manifestReads = 0;
  });

  it('1 + 6: allows latest with zero manifest reads and rejects unreferenced legacy version with 404 ACTION_VERSION_INACTIVE without starting isolate', async () => {
    const loader = fakeLoader();
    const gate = new FactoryGate(loader, origin);

    const ok = await gate.fetch(new Request(`http://render:3000/api/server-action/${ACT_V2}/save`, { method: 'POST' }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ version: '2.0.0', retiredHeader: null });
    expect(state.manifestReads).toBe(0);

    const inactive = await gate.fetch(new Request(`http://render:3000/api/server-action/${ACT_V1}/save`, { method: 'POST' }));
    expect(inactive.status).toBe(404);
    expect((await inactive.json()).error.code).toBe('ACTION_VERSION_INACTIVE');
    expect(loader.log.some((entry) => entry.includes('1.0.0'))).toBe(false);
  });

  it('2: allows legacy version when referenced by a published page, endpoint, or prefab in manifest.json', async () => {
    state.roots = {
      v: 1,
      pages: {
        home: { root: COMP_V2, refs: [COMP_V2] },
        legacy: { root: COMP_V1, refs: [COMP_V1] },
      },
      prefabs: {},
    };
    const loader = fakeLoader();
    const gate = new FactoryGate(loader, origin);

    const ok = await gate.fetch(new Request(`http://render:3000/api/server-action/${ACT_V1}/save`, { method: 'POST' }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ version: '1.0.0', retiredHeader: null });
  });

  it('3: allows legacy version inside a verified draft preview while keeping published calls blocked', async () => {
    const loader = fakeLoader();
    const gate = new FactoryGate(loader, origin);
    const previewGrant = await factoryPreviewGrant('home.draft-v1');

    const published = await gate.fetch(new Request(`http://render:3000/api/server-action/${ACT_V1}/save`, { method: 'POST' }));
    expect(published.status).toBe(404);
    expect((await published.json()).error.code).toBe('ACTION_VERSION_INACTIVE');

    const preview = await gate.fetch(
      new Request(`http://render:3000/api/server-action/${ACT_V1}/save`, {
        method: 'POST',
        headers: {
          'x-mosetta-draft-access': '1',
          'x-mosetta-block-origin': 'preview=home.draft-v1&node=cart-node',
        },
      }),
      undefined,
      previewGrant,
    );
    expect(preview.status).toBe(200);
    expect(await preview.json()).toEqual({ version: '1.0.0', retiredHeader: null });
  });

  it('4 + 5: enforces host retired-versions header, strips client spoofing, and restores access once removed', async () => {
    state.roots = {
      v: 1,
      pages: { legacy: { root: COMP_V1, refs: [COMP_V1] } },
      prefabs: {},
    };
    const loader = fakeLoader();
    const gate = new FactoryGate(loader, origin);

    // Client tries to spoof x-mosetta-retired-versions to disable latest 2.0.0.
    const spoofed = new Request(`http://render:3000/api/server-action/${ACT_V2}/save`, {
      method: 'POST',
      headers: { [RETIRED_VERSIONS_HEADER]: '@acme/shop@2.0.0' },
    });
    const stripped = withRetiredVersions(stripHostRouting(spoofed), []);
    expect(stripped.headers.has(RETIRED_VERSIONS_HEADER)).toBe(false);
    const okLatest = await gate.fetch(stripped);
    expect(okLatest.status).toBe(200);
    expect(await okLatest.json()).toEqual({ version: '2.0.0', retiredHeader: null });

    // Host marks 1.0.0 retired: even referenced legacy 1.0.0 returns 404 ACTION_VERSION_RETIRED.
    const retiredReq = withRetiredVersions(
      new Request(`http://render:3000/api/server-action/${ACT_V1}/save`, { method: 'POST' }),
      ['@acme/shop@1.0.0'],
    );
    const retiredRes = await gate.fetch(retiredReq);
    expect(retiredRes.status).toBe(404);
    expect((await retiredRes.json()).error.code).toBe('ACTION_VERSION_RETIRED');

    // Host restores 1.0.0: referenced legacy 1.0.0 works again.
    const restoredReq = withRetiredVersions(
      new Request(`http://render:3000/api/server-action/${ACT_V1}/save`, { method: 'POST' }),
      [],
    );
    const restoredRes = await gate.fetch(restoredReq);
    expect(restoredRes.status).toBe(200);
    expect(await restoredRes.json()).toEqual({ version: '1.0.0', retiredHeader: null });
  });

  it('7: keeps pinned external HTTPS palettes (PM-0009) active without regressions', async () => {
    const loader = fakeLoader();
    const providers = [
      { name: 'host', store: 'public-code', intent: 'read', connector: { transport: 'web', url: origin } },
      { name: 'host', store: 'private-code', intent: 'read', connector: { transport: 'web', url: `${origin}private/` } },
      { name: 'ext', source: 'ext/cdn.example', store: 'public-code', intent: 'read', connector: { transport: 'web', url: `${origin}ext-public/` } },
      { name: 'ext', source: 'ext/cdn.example', store: 'private-code', intent: 'read', connector: { transport: 'web', url: `${origin}ext-private/` } },
      { name: 'content', store: 'content', intent: 'read', connector: { transport: 's3', endpoint: `${origin}__mosetta_s3__/`, bucket: 'content', accessKeyId: 'a', secretAccessKey: 'b' } },
    ];
    const gate = new FactoryGate(loader, origin, undefined, providers);
    const req = new Request(`http://render:3000/api/server-action/${EXT_ACT}/ping`, { method: 'POST' });
    const res = await gate.fetch(req);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: 'ext-1.0.0', retiredHeader: null });
    expect(state.manifestReads).toBe(0);
  });
});
