import { describe, expect, it, vi } from 'vitest';
import { BLOCK_ORIGIN_HEADER, DRAFT_ACCESS_HEADER, serverActionRoute } from '@mosetta/server-action/core';
import type { IStoreConnector } from '@mosetta/stores';
import { FactoryGate, RETIRED_VERSIONS_HEADER, retiredVersionsOf } from '../src/FactoryGate';
import { buildPreviewToken } from '../src/previewToken';
import { artifactPath } from '../src/router/closure';
import { createStoreCapability, storeGrantFor } from '../src/storeGrant';
import type { IWorkerLoader } from '../src/types';

const PKG = '@acme/shop';
const V1 = '0.0.1';
const V2 = '0.0.2';
const ACT_V1 = `${PKG}@${V1}/cart/server`;
const ACT_V2 = `${PKG}@${V2}/cart/server`;
const COMP_V1 = `${PKG}@${V1}/cart/component`;
const COMP_V2 = `${PKG}@${V2}/cart/component`;

function makeGateHarness(options: {
  manifest: Record<string, unknown>;
  drafts?: Record<string, unknown>;
  latest?: string;
}) {
  const latest = options.latest ?? V2;
  let manifestReads = 0;
  let manifestBody = options.manifest;

  const publicOrigin = 'https://code.test/public/';
  const privateOrigin = 'https://code.test/private/';
  const contentOrigin = 'https://content.test/';
  const registry: IStoreConnector[] = [
    { name: 'pub', store: 'public-code', intent: 'read', connector: { transport: 'web', url: publicOrigin } },
    { name: 'priv', store: 'private-code', intent: 'read', connector: { transport: 'web', url: privateOrigin } },
    { name: 'content', store: 'content', intent: 'read', connector: { transport: 'web', url: contentOrigin } },
  ];

  const storeFiles = new Map<string, { body: unknown; etag?: string }>([
    [`${publicOrigin}index.json`, {
      etag: '"pub-v2"',
      body: { version: 1, palettes: { [PKG]: { latest, versions: [V1, V2] } } },
    }],
    [`${privateOrigin}index.json`, {
      etag: '"priv-v2"',
      body: { version: 1, palettes: { [PKG]: { latest, versions: [V1, V2] } } },
    }],
    [`${publicOrigin}${PKG}@${V1}/manifest.json`, {
      body: { version: 1, pkg: PKG, release: V1, entities: [{ id: COMP_V1, assets: [], dependencies: [] }] },
    }],
    [`${publicOrigin}${PKG}@${V2}/manifest.json`, {
      body: { version: 1, pkg: PKG, release: V2, entities: [{ id: COMP_V2, assets: [], dependencies: [] }] },
    }],
    [`${privateOrigin}${PKG}@${V1}/manifest.json`, {
      body: {
        version: 1,
        pkg: PKG,
        release: V1,
        entities: [{
          id: ACT_V1,
          assets: [],
          dependencies: [],
          offers: { actions: [{ name: 'addItem', capabilities: ['block.settings'] }], handlers: [] },
        }],
      },
    }],
    [`${privateOrigin}${PKG}@${V2}/manifest.json`, {
      body: {
        version: 1,
        pkg: PKG,
        release: V2,
        entities: [{
          id: ACT_V2,
          assets: [],
          dependencies: [],
          offers: { actions: [{ name: 'addItem', capabilities: ['block.settings'] }], handlers: [] },
        }],
      },
    }],
    [`${privateOrigin}${artifactPath(ACT_V1)}`, { body: 'export default {}' }],
    [`${privateOrigin}${artifactPath(ACT_V2)}`, { body: 'export default {}' }],
  ]);

  const fetchImpl: typeof fetch = vi.fn((input) => {
    const req = input instanceof Request ? input : new Request(input);
    const url = req.url;
    if (url === `${contentOrigin}manifest.json`) {
      manifestReads += 1;
      return Promise.resolve(Response.json(manifestBody, { headers: { etag: `"m-${manifestReads}"` } }));
    }
    for (const [key, doc] of Object.entries(options.drafts ?? {})) {
      if (url === `${contentOrigin}${key}`) {
        return Promise.resolve(Response.json(doc));
      }
    }
    const found = storeFiles.get(url);
    if (found) {
      if (typeof found.body === 'string') {
        return Promise.resolve(new Response(found.body, { headers: { 'content-type': 'application/javascript' } }));
      }
      return Promise.resolve(Response.json(found.body, {
        headers: { ...(found.etag ? { etag: found.etag } : {}), 'cache-control': 'public, max-age=31536000, immutable' },
      }));
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  const loader: IWorkerLoader = {
    get: (_id, build) => ({
      getEntrypoint: () => ({
        fetch: async (req: Request) => {
          await build();
          return Response.json({ ok: true, pathname: new URL(req.url).pathname });
        },
      }),
    }),
  };

  const gate = new FactoryGate(loader, publicOrigin, fetchImpl, registry, null, 'test-scope');
  const previewGrant = (
    g: Parameters<typeof storeGrantFor>[0],
    asked: Request,
    view: Parameters<typeof storeGrantFor>[2],
    assets?: Parameters<typeof storeGrantFor>[3],
  ) => createStoreCapability(storeGrantFor(g, asked, view, assets, undefined, {
    isolationKey: 'preview-iso-1',
    reader: {
      fetch: async (req: Request) => {
        const { key } = await req.json() as { key: string };
        const doc = options.drafts?.[key];
        return doc ? Response.json(doc) : new Response(null, { status: 404 });
      },
    },
  }), fetchImpl);
  return {
    gate,
    previewGrant,
    get manifestReads() {
      return manifestReads;
    },
    setManifest(next: Record<string, unknown>) {
      manifestBody = next;
    },
  };
}

describe('PM-0089 ServerAction version lifecycle in FactoryGate', () => {
  it('parses, deduplicates, and filters malformed x-mosetta-retired-versions header values', () => {
    const headers = new Headers({
      [RETIRED_VERSIONS_HEADER]: ' @acme/shop@0.0.1 , bad , @acme/shop@live , plain@1.2.0 , @acme/shop@0.0.1 ',
    });
    expect(retiredVersionsOf(headers)).toEqual(['@acme/shop@0.0.1', 'plain@1.2.0']);
  });

  it('allows happy path (ver === latest) with zero manifest.json reads', async () => {
    const harness = makeGateHarness({
      manifest: { version: 1, revision: 1, generation: 'g1', config: {}, icon: null, routes: [], gone: [], prefabs: {}, roots: { v: 1, pages: {}, prefabs: {} } },
    });
    const res = await harness.gate.fetch(new Request(`https://site.test${serverActionRoute(ACT_V2, 'addItem')}`, {
      method: 'POST',
      body: '{}',
    }));
    expect(res.status).toBe(200);
    expect(harness.manifestReads).toBe(0);
  });

  it('rejects unreferenced legacy version with 404 ACTION_VERSION_INACTIVE even while still in index.json', async () => {
    const harness = makeGateHarness({
      manifest: {
        version: 1,
        revision: 2,
        generation: 'g2',
        config: {},
        icon: null,
        routes: [{ pattern: '/', name: 'home', rev: 2, blob: 'blobs/' + 'a'.repeat(64) + '.json' }],
        gone: [],
        prefabs: {},
        roots: { v: 1, pages: { home: { root: COMP_V2, refs: [COMP_V2] } }, prefabs: {} },
      },
    });
    const res = await harness.gate.fetch(new Request(`https://site.test${serverActionRoute(ACT_V1, 'addItem')}`, {
      method: 'POST',
      body: '{}',
    }));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: { code: 'ACTION_VERSION_INACTIVE', name: ACT_V1 } });
  });

  it('keeps legacy version alive (200) while referenced by a published page, prefab, or endpoint and drops to 404 as soon as manifest updates', async () => {
    const harness = makeGateHarness({
      manifest: {
        version: 1,
        revision: 1,
        generation: 'g1',
        config: {},
        icon: null,
        routes: [{ pattern: '/shop', name: 'shop', rev: 1, blob: 'blobs/' + 'b'.repeat(64) + '.json' }],
        gone: [],
        prefabs: {},
        roots: { v: 1, pages: { shop: { root: COMP_V1, refs: [COMP_V1] } }, prefabs: {} },
      },
    });
    const url = `https://site.test${serverActionRoute(ACT_V1, 'addItem')}`;
    const alive = await harness.gate.fetch(new Request(url, { method: 'POST', body: '{}' }));
    expect(alive.status).toBe(200);

    // Once the page is upgraded to V2, V1 immediately becomes 404 ACTION_VERSION_INACTIVE.
    harness.setManifest({
      version: 1,
      revision: 2,
      generation: 'g2',
      config: {},
      icon: null,
      routes: [{ pattern: '/shop', name: 'shop', rev: 2, blob: 'blobs/' + 'c'.repeat(64) + '.json' }],
      gone: [],
      prefabs: {},
      roots: { v: 1, pages: { shop: { root: COMP_V2, refs: [COMP_V2] } }, prefabs: {} },
    });
    const gone = await harness.gate.fetch(new Request(url, { method: 'POST', body: '{}' }));
    expect(gone.status).toBe(404);
    expect(await gone.json()).toEqual({ error: { code: 'ACTION_VERSION_INACTIVE', name: ACT_V1 } });
  });

  it('allows legacy version in draft preview when DRAFT_ACCESS_HEADER=1 and draft block matches pkg@ver, rejects without draft access', async () => {
    const token = buildPreviewToken('landing', 'draft-01');
    const harness = makeGateHarness({
      manifest: {
        version: 1,
        revision: 2,
        generation: 'g2',
        config: {},
        icon: null,
        routes: [],
        gone: [],
        prefabs: {},
        roots: { v: 1, pages: {}, prefabs: {} },
      },
      drafts: {
        'pages/landing/drafts/draft-01.json': {
          id: 'root',
          reference: COMP_V2,
          children: [{ id: 'cart-node', reference: COMP_V1, settings: { tax: 5 } }],
        },
      },
    });
    const url = `https://site.test${serverActionRoute(ACT_V1, 'addItem')}`;

    const withoutDraft = await harness.gate.fetch(new Request(url, {
      method: 'POST',
      headers: { [BLOCK_ORIGIN_HEADER]: `preview=${token}&node=cart-node` },
      body: '{}',
    }));
    expect(withoutDraft.status).toBe(404);
    expect(await withoutDraft.json()).toEqual({ error: { code: 'ACTION_VERSION_INACTIVE', name: ACT_V1 } });

    const withDraft = await harness.gate.fetch(new Request(url, {
      method: 'POST',
      headers: {
        [DRAFT_ACCESS_HEADER]: '1',
        [BLOCK_ORIGIN_HEADER]: `preview=${token}&node=cart-node`,
      },
      body: '{}',
    }), undefined, harness.previewGrant);
    expect(withDraft.status).toBe(200);
  });

  it('returns 404 ACTION_VERSION_RETIRED immediately when retired header names pkg@ver, and 200 again once restored', async () => {
    const harness = makeGateHarness({
      manifest: {
        version: 1,
        revision: 1,
        generation: 'g1',
        config: {},
        icon: null,
        routes: [
          { pattern: '/shop', name: 'shop', rev: 1, blob: 'blobs/' + 'd'.repeat(64) + '.json' },
          { pattern: '/api/cart', name: 'cartApi', rev: 1, blob: 'blobs/' + 'e'.repeat(64) + '.json', endpoint: 'action' },
        ],
        gone: [],
        prefabs: {},
        roots: {
          v: 1,
          pages: {
            shop: { root: COMP_V1, refs: [COMP_V1] },
            cartApi: { refs: [], endpoint: { pattern: '/api/cart', kind: 'action', module: ACT_V1, action: 'addItem' } },
          },
          prefabs: {},
        },
      },
    });
    const actionUrl = `https://site.test${serverActionRoute(ACT_V1, 'addItem')}`;

    const retiredAction = await harness.gate.fetch(new Request(actionUrl, {
      method: 'POST',
      headers: { [RETIRED_VERSIONS_HEADER]: `${PKG}@${V1}` },
      body: '{}',
    }));
    expect(retiredAction.status).toBe(404);
    expect(await retiredAction.json()).toEqual({ error: { code: 'ACTION_VERSION_RETIRED', name: ACT_V1 } });

    const retiredEndpoint = await harness.gate.fetch(new Request('https://site.test/api/cart', {
      method: 'POST',
      headers: { [RETIRED_VERSIONS_HEADER]: `${PKG}@${V1}` },
      body: '{}',
    }));
    expect(retiredEndpoint.status).toBe(404);
    expect(await retiredEndpoint.json()).toEqual({ error: { code: 'ACTION_VERSION_RETIRED', name: ACT_V1 } });

    const restoredAction = await harness.gate.fetch(new Request(actionUrl, { method: 'POST', body: '{}' }));
    expect(restoredAction.status).toBe(200);
  });
});
