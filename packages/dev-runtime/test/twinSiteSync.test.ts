import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DevTwinCacheStore, sha256DigestOf } from '../src/twin/twinCache';
import { DevTwinRuntime, TWIN_CODE_PREFIX, TWIN_PRIVATE_ORIGIN } from '../src/twin/twinRuntime';
import { syncLocalSiteTwin } from '../src/twin/twinSiteSync';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]);
const PRIV_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9, 9]);
const PUB_ID = '11111111-1111-1111-1111-111111111111';
const PUB_INC = '22222222-2222-2222-2222-222222222222';
const PRIV_ID = '33333333-3333-3333-3333-333333333333';
const PRIV_INC = '44444444-4444-4444-4444-444444444444';

function buildMockRemoteFetch(log: { readonly calls: { method: string; url: string }[]; offline: boolean }) {
  const editorCompBytes = new TextEncoder().encode('export default function EditorPage() {}');
  const editorCompSri = sha256DigestOf(editorCompBytes).sri;
  const uiCompBytes = new TextEncoder().encode('export default function RemoteHeading() {}');
  const uiCompSri = sha256DigestOf(uiCompBytes).sri;
  const sitePages = {
    format: 1,
    palette: '@mosetta/editor',
    version: '0.0.140',
    entries: [
      {
        kind: 'pages',
        name: 'workbench',
        locked: true,
        document: {
          id: 'workbench',
          reference: '@mosetta/editor@0.0.140/page',
          pattern: '/workbench/{...rest}',
          children: [],
        },
      },
    ],
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const req = input instanceof Request && !init ? input : new Request(input, init);
    log.calls.push({ method: req.method, url: req.url });
    if (log.offline) throw new TypeError('network down');

    const url = new URL(req.url);
    if (url.pathname === '/__mosetta__/capabilities/downscope' && req.method === 'POST') {
      return Response.json({ accessToken: 'narrowed-ro-token', capabilities: ['content.read', 'media.read', 'code.read', 'database.read', 'actions.invoke'] });
    }
    if (url.pathname === '/__mosetta__/capabilities') {
      return Response.json({
        version: 1,
        site: {
          id: 'proj_demo',
          subdomain: 'demo',
          namespace: 'demo',
          origin: 'https://demo.mosetta.link',
          publicOrigin: 'https://demo.mosetta.link',
          platformOrigin: 'https://platform.mosetta.link',
          apiOrigin: 'https://api.mosetta.link',
        },
        capabilities: ['content.read', 'media.read', 'code.read', 'database.read', 'actions.invoke'],
        readOnly: true,
        disabledDistributions: [],
        disabledExtensions: [],
        palettes: [
          {
            palette: '@mosetta/editor',
            source: 'editor',
            publicBase: 'https://code.mosetta.link/projects/editor/',
            hasPrivateCode: false,
          },
          {
            palette: '@mosetta/ui-kit-react',
            source: 'ui-kit',
            publicBase: 'https://code.mosetta.link/projects/ui-kit/',
            hasPrivateCode: false,
          },
          {
            palette: 'my-palette',
            source: 'demo',
            publicBase: 'https://code.mosetta.link/projects/demo/',
            hasPrivateCode: true,
          },
        ],
        servedServices: [{ brand: '@mosetta/assistant', publisher: 'https://assistant.mosetta.link' }],
        declaredSecrets: [{ scope: '/my-palette', name: 'PAYMENT_API_KEY' }],
        mediaBase: 'https://demo.mosetta.link/__mosetta__/media/resource/',
      });
    }
    if (url.pathname === '/__mosetta__/capabilities/actions/@mosetta/ui-kit-react@0.0.15/catalog/server/list' && req.method === 'POST') {
      return Response.json({
        proxiedViaCapabilities: true,
        readOnlyHeader: req.headers.get('x-mosetta-capabilities-mode'),
        tokenUsed: req.headers.get('authorization'),
      });
    }
    if (url.href === 'https://code.mosetta.link/projects/editor/index.json') {
      return Response.json({ version: 1, palettes: { '@mosetta/editor': { latest: '0.0.140', versions: ['0.0.140'], internal: true } } });
    }
    if (url.href === 'https://code.mosetta.link/projects/editor/@mosetta/editor@0.0.140/manifest.json') {
      return Response.json({
        version: 1,
        pkg: '@mosetta/editor',
        release: '0.0.140',
        entities: [{
          id: '@mosetta/editor@0.0.140/page/component',
          reference: { namespace: '@mosetta/editor', version: '0.0.140', name: 'page', type: 'component' },
          integrity: editorCompSri,
          dependencies: [],
          assets: [],
        }],
      });
    }
    if (url.href === 'https://code.mosetta.link/projects/editor/@mosetta/editor@0.0.140/page/page.component.js') {
      return new Response(editorCompBytes, { headers: { 'content-type': 'text/javascript' } });
    }
    if (url.href === 'https://code.mosetta.link/projects/editor/@mosetta/editor@0.0.140/site-pages.json') {
      return Response.json(sitePages);
    }
    if (url.href === 'https://code.mosetta.link/projects/ui-kit/index.json') {
      return Response.json({ version: 1, palettes: { '@mosetta/ui-kit-react': { latest: '0.0.15', versions: ['0.0.15'] } } });
    }
    if (url.href === 'https://code.mosetta.link/projects/ui-kit/@mosetta/ui-kit-react@0.0.15/manifest.json') {
      return Response.json({
        version: 1,
        pkg: '@mosetta/ui-kit-react',
        release: '0.0.15',
        entities: [{
          id: '@mosetta/ui-kit-react@0.0.15/heading/component',
          reference: { namespace: '@mosetta/ui-kit-react', version: '0.0.15', name: 'heading', type: 'component' },
          integrity: uiCompSri,
          dependencies: [],
          assets: [],
        }],
      });
    }
    if (url.href === 'https://code.mosetta.link/projects/ui-kit/@mosetta/ui-kit-react@0.0.15/heading/heading.component.js') {
      return new Response(uiCompBytes, { headers: { 'content-type': 'text/javascript' } });
    }
    if (url.href === 'https://api.mosetta.link/mcp' && req.method === 'POST') {
      const rpc = (await req.json()) as { params?: { name?: string; arguments?: Record<string, unknown> } };
      const tool = rpc.params?.name;
      if (tool === 'list_pages' && rpc.params?.arguments?.kind === 'pages') {
        return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: [{ name: 'home', scopeId: 'common', live: 2 }] } });
      }
      if (tool === 'list_pages' && rpc.params?.arguments?.kind === 'prefabs') {
        return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: [] } });
      }
      if (tool === 'read_page') {
        return Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: {
            structuredContent: {
              page: {
                id: 'home',
                reference: '@mosetta/editor@0.0.140/page',
                pattern: '/',
                children: [{ id: 'hero1', reference: 'my-palette@0.0.1/hero', settings: {} }],
              },
            },
          },
        });
      }
      if (tool === 'list_media') {
        return Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: {
            structuredContent: {
              items: [
                { resourceId: PUB_ID, incarnation: PUB_INC, sha256: sha256DigestOf(PNG_BYTES).sha256, type: 'image/png', name: 'hero.png', scopeId: 'common', published: true },
                { resourceId: PRIV_ID, incarnation: PRIV_INC, sha256: sha256DigestOf(PRIV_BYTES).sha256, type: 'image/png', name: 'draft.png', scopeId: 'common', published: false },
              ],
            },
          },
        });
      }
      if (tool === 'read_media' && rpc.params?.arguments?.resourceId === PRIV_ID) {
        return Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: { structuredContent: { dataBase64: Buffer.from(PRIV_BYTES).toString('base64'), type: 'image/png' } },
        });
      }
    }
    if (url.pathname === `/__mosetta__/media/resource/${PUB_ID}/${PUB_INC}`) {
      return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } });
    }
    if (url.origin === 'https://assistant.mosetta.link' && url.pathname.startsWith('/api/server-action/')) {
      return Response.json({ proxiedFrom: 'assistant', authPresent: Boolean(req.headers.get('authorization')) });
    }
    return new Response(null, { status: 404 });
  };
  return fetchImpl;
}

describe('syncLocalSiteTwin + DevTwinRuntime (cache, offline, local > remote, media, served_by)', () => {
  it('caches remote palettes by SHA-256, skips local override, works offline, and isolates media/uploads/services', async () => {
    const appRoot = makeTempDir('twin-app-');
    const cacheDir = makeTempDir('twin-cache-');
    fs.writeFileSync(path.join(appRoot, 'package.json'), JSON.stringify({ name: 'my-palette', version: '0.0.2' }));

    const log = { calls: [] as { method: string; url: string }[], offline: false };
    const fetchImpl = buildMockRemoteFetch(log);

    const synced = await syncLocalSiteTwin({
      appRoot,
      siteOrigin: 'https://demo.mosetta.link',
      subdomain: 'demo',
      cabinetOrigin: 'https://platform.mosetta.link',
      apiOrigin: 'https://api.mosetta.link',
      token: 'test-token',
      allowedTokenOrigins: ['https://platform.mosetta.link', 'https://api.mosetta.link', 'https://demo.mosetta.link', 'https://assistant.mosetta.link'],
      cacheDir,
      fetchImpl,
    });

    expect(synced.offline).toBe(false);
    expect(synced.remoteAuth.downscoped).toBe(true);
    expect(synced.remoteAuth.token).toBe('narrowed-ro-token');
    expect(synced.remotePalettes).toEqual(['@mosetta/editor', '@mosetta/ui-kit-react', 'my-palette']);
    expect(synced.skippedLocalPalettes).toEqual(['my-palette']);
    expect(synced.releases.map((r) => `${r.palette}@${r.version}`)).toEqual([
      '@mosetta/editor@0.0.140',
      '@mosetta/ui-kit-react@0.0.15',
    ]);
    expect(synced.secrets.missing.map((m) => m.name)).toEqual(['PAYMENT_API_KEY']);

    // Local snapshot rewrote my-palette@0.0.1 -> my-palette@0.0.2 and materialized @mosetta/editor site-pages.json
    const homeDoc = JSON.parse(fs.readFileSync(path.join(synced.workspace.contentBase, 'pages', 'home', 'versions', '2.json'), 'utf8'));
    expect(homeDoc.children[0].reference).toBe('my-palette@0.0.2/hero');
    expect(fs.existsSync(path.join(synced.workspace.contentBase, 'pages', 'workbench', 'page.json'))).toBe(true);
    // Original appRoot pages/ was NEVER modified
    expect(fs.existsSync(path.join(appRoot, 'pages'))).toBe(false);

    // Second sync with remote completely offline succeeds 100% from ~/.mosetta/cache/
    log.offline = true;
    const offlineSynced = await syncLocalSiteTwin({
      appRoot,
      siteOrigin: 'https://demo.mosetta.link',
      subdomain: 'demo',
      cabinetOrigin: 'https://platform.mosetta.link',
      apiOrigin: 'https://api.mosetta.link',
      cacheDir,
      fetchImpl,
    });
    expect(offlineSynced.offline).toBe(true);
    expect(offlineSynced.releases.map((r) => r.palette)).toEqual(['@mosetta/editor', '@mosetta/ui-kit-react']);

    // Runtime serving: providers skip local package, twin-code serves cached bytes, private-code isolated
    log.offline = false;
    const runtime = new DevTwinRuntime(synced, { fetchImpl, localPackages: ['my-palette'] });
    expect(runtime.editorVersion()).toBe('0.0.140');
    const providers = runtime.providers('http://127.0.0.1:4000', new Set(['my-palette']));
    expect(providers.map((p) => p.source)).toEqual(['editor', 'ui-kit']);

    const codeRes = await runtime.handleRoute(
      new Request(`http://127.0.0.1:4000${TWIN_CODE_PREFIX}ui-kit/@mosetta/ui-kit-react@0.0.15/heading/heading.component.js`),
      new URL(`http://127.0.0.1:4000${TWIN_CODE_PREFIX}ui-kit/@mosetta/ui-kit-react@0.0.15/heading/heading.component.js`),
      { principal: null },
    );
    expect(codeRes?.status).toBe(200);
    expect(await codeRes!.text()).toContain('RemoteHeading');

    const catFetch = runtime.catalogFetch(fetchImpl, 'http://127.0.0.1:4000');
    const privMiss = await catFetch(`${TWIN_PRIVATE_ORIGIN}${TWIN_CODE_PREFIX}ui-kit/index.json`);
    expect(privMiss.status).toBe(404);

    // Public media read-through + offline cache hit
    const pubUrl = new URL(`http://127.0.0.1:4000/__mosetta__/media/resource/${PUB_ID}/${PUB_INC}`);
    const pubMedia = await runtime.handleRoute(new Request(pubUrl), pubUrl, { principal: null });
    expect(pubMedia?.status).toBe(200);
    expect(new Uint8Array(await pubMedia!.arrayBuffer())).toEqual(PNG_BYTES);

    // Private media: 401 without session, 200 with session via read-only MCP read_media, cached offline!
    const privUrl = new URL(`http://127.0.0.1:4000/__mosetta__/media/resource/${PRIV_ID}/${PRIV_INC}`);
    const privDenied = await runtime.handleRoute(new Request(privUrl), privUrl, { principal: null });
    expect(privDenied?.status).toBe(401);

    const session = { session: 'a'.repeat(64), root: 'r'.repeat(64), expiresAtMs: Date.now() + 60_000 };
    const privAllowed = await runtime.handleRoute(new Request(privUrl), privUrl, { principal: session, expectedRoot: session.root });
    expect(privAllowed?.status).toBe(200);
    expect(new Uint8Array(await privAllowed!.arrayBuffer())).toEqual(PRIV_BYTES);

    // Go offline: both public and private media serve from ~/.mosetta/cache/media/
    log.offline = true;
    const privOffline = await runtime.handleRoute(new Request(privUrl), privUrl, { principal: session, expectedRoot: session.root });
    expect(privOffline?.status).toBe(200);
    expect(new Uint8Array(await privOffline!.arrayBuffer())).toEqual(PRIV_BYTES);

    // Local media upload stays strictly local (zero remote calls even while offline!)
    const callsBeforeUpload = log.calls.length;
    const uploadReq = new Request('http://127.0.0.1:4000/__mosetta__/media/upload', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'local.png', type: 'image/png' }),
    });
    const uploadRes = await runtime.handleRoute(uploadReq, new URL(uploadReq.url), { principal: session, expectedRoot: session.root });
    expect(uploadRes?.status).toBe(200);
    const { ticket, upload } = await uploadRes!.json() as { ticket: string; upload: { url: string } };
    const putReq = new Request(upload.url, { method: 'PUT', body: PNG_BYTES });
    expect((await runtime.handleRoute(putReq, new URL(putReq.url), { principal: session, expectedRoot: session.root }))?.status).toBe(200);
    const compReq = new Request('http://127.0.0.1:4000/__mosetta__/media/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket, isPublic: true }),
    });
    const compRes = await runtime.handleRoute(compReq, new URL(compReq.url), { principal: session, expectedRoot: session.root });
    const uploaded = await compRes!.json() as { reference: string };
    const localServeUrl = new URL(`http://127.0.0.1:4000${uploaded.reference}`);
    const localServe = await runtime.handleRoute(new Request(localServeUrl), localServeUrl, { principal: null });
    expect(localServe?.status).toBe(200);
    expect(new Uint8Array(await localServe!.arrayBuffer())).toEqual(PNG_BYTES);
    expect(log.calls.length).toBe(callsBeforeUpload);

    // served_by service proxy forwards to live service origin with authorized Bearer token
    log.offline = false;
    const svcReq = new Request('http://127.0.0.1:4000/api/server-action/@mosetta/assistant@0.0.1/chat/server/ask', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'hello' }),
    });
    const svcRes = await runtime.handleRoute(svcReq, new URL(svcReq.url), { principal: session });
    expect(svcRes?.status).toBe(200);
    expect(await svcRes!.json()).toEqual({ proxiedFrom: 'assistant', authPresent: true });

    // Non-local remote palette ServerAction proxies via /__mosetta__/capabilities/actions/* with downscoped read-only token
    const remoteActionReq = new Request('http://127.0.0.1:4000/api/server-action/@mosetta/ui-kit-react@0.0.15/catalog/server/list', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const remoteActionRes = await runtime.handleRoute(remoteActionReq, new URL(remoteActionReq.url), { principal: session });
    expect(remoteActionRes?.status).toBe(200);
    expect(await remoteActionRes!.json()).toEqual({
      proxiedViaCapabilities: true,
      readOnlyHeader: 'read-only',
      tokenUsed: 'Bearer narrowed-ro-token',
    });
    expect(runtime.shouldUseRemoteDatabase('my-palette')).toBe(true);
    expect(runtime.shouldUseRemoteDatabase('brand-new-local-palette')).toBe(false);

    // Verify cache store persisted the site snapshot
    expect(new DevTwinCacheStore(cacheDir).getSiteSnapshot('https://demo.mosetta.link')?.subdomain).toBe('demo');
  });
});
