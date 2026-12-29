import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ISiteManifest } from '@mosetta/content/manifest';
import type { IArtifactRef } from '@mosetta/router/core';
import { ISOLATE_ENTRY_MODULE, RECOMPOSE_REFS_HEADER, SITE_ENGINE_HEADER, storesFromSingleOrigin } from '@mosetta/router/core';
import type { IModuleDescription } from '@mosetta/server-action/core';
import { StoreConnectors } from '@mosetta/stores';
import { runAndCacheAnswer } from '../src/factory/gateAnswer';
import { chooseLineFor } from '../src/factory/gateRouting';
import type { IGateDeps, ILineChosen, ISiteAsked } from '../src/factory/gateRouting';
import { LineRunner } from '../src/factory/lineRunner';
import type { IGrants, ILocated } from '../src/factory/shared';
import { StoreResolver, sriOf } from '../src/factory/shared';
import { SiteKnowledge } from '../src/factory/siteKnowledge';
import { LruCache } from '../src/internal/lruCache';
import { ServerTiming } from '../src/serverTiming';
import type { IFactoryTileDescriptor } from '../src/siteComposition';
import type { IRuntimeContextTarget, IWorkerLoader } from '../src/types';

const dispatchCalls: Array<{ readonly workerName: string; readonly runtimeTarget?: IRuntimeContextTarget }> = [];

vi.mock('../src/factory/dispatchLine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/factory/dispatchLine')>();
  return {
    ...actual,
    dispatchLine: (input: Parameters<typeof actual.dispatchLine>[0]) => {
      dispatchCalls.push({
        workerName: input.workerName,
        ...(Object.prototype.hasOwnProperty.call(input, 'runtimeTarget') ? { runtimeTarget: input.runtimeTarget } : {}),
      });
      return actual.dispatchLine(input);
    },
  };
});

afterEach(() => {
  dispatchCalls.length = 0;
  vi.restoreAllMocks();
});

const ORIGIN = 'https://cdn.test';
const ROOT_V1 = '@acme/ui@1.0.0/root/component';
const ROOT_SSR_V1 = '@acme/ui@1.0.0/root/ssr';
const ALT_ROOT_V1 = '@acme/ui@1.0.0/alt/component';
const ALT_SSR_V1 = '@acme/ui@1.0.0/alt/ssr';
const ORDERS_V1 = '@acme/shop@1.0.0/orders/server';
const ORDERS_V2 = '@acme/shop@2.0.0/orders/server';
const BILLING_V1 = '@acme/shop@1.0.0/billing/server';
const MCP_V1 = '@mosetta/editor@1.0.0/mcp/server';

function makeManifest(overrides: Partial<ISiteManifest> = {}): ISiteManifest {
  return {
    version: 1,
    revision: 1,
    generation: 'gen-1',
    config: { languages: { defaultLanguage: 'en', languages: ['en', 'ru'] } },
    icon: null,
    routes: [
      { pattern: '/', name: 'home', rev: 1, blob: 'blobs/home-r1.json' },
      { pattern: '/account', name: 'account', rev: 1, blob: 'blobs/account-r1.json', private: true },
      { pattern: '/blog/{slug}', name: 'post', rev: 3, blob: 'blobs/post-r3.json' },
      { pattern: '/api/orders', name: 'ordersEndpoint', rev: 1, blob: 'blobs/orders-ep.json', endpoint: 'action' },
      { pattern: '/mcp', name: 'mcpEndpoint', rev: 1, blob: 'blobs/mcp-ep.json', endpoint: 'handler' },
    ],
    gone: ['/old'],
    prefabs: {},
    roots: {
      v: 1,
      pages: {
        home: { root: ROOT_V1, refs: [] },
        account: { root: ROOT_V1, refs: [], private: true },
        post: { root: ALT_ROOT_V1, refs: [] },
        ordersEndpoint: { refs: [], endpoint: { pattern: '/api/orders', kind: 'action', module: ORDERS_V1, action: 'create' } },
        mcpEndpoint: { refs: [], endpoint: { pattern: '/mcp', kind: 'handler', module: MCP_V1, handler: 'mcp' } },
      },
      prefabs: {},
    },
    ...overrides,
  };
}

function makeSnap(extraOffers: ReadonlyMap<string, IModuleDescription> = new Map()): IFactoryTileDescriptor {
  const offers = new Map<string, IModuleDescription>([
    [ORDERS_V1, { actions: [{ name: 'create', description: 'Create', input: { type: 'object' } }, { name: 'cancel', description: 'Cancel', input: { type: 'object' } }], handlers: [] }],
    [ORDERS_V2, { actions: [{ name: 'create', description: 'Create', input: { type: 'object' } }], handlers: [] }],
    [BILLING_V1, { actions: [{ name: 'charge', description: 'Charge', input: { type: 'object' } }], handlers: [] }],
    [MCP_V1, { actions: [], handlers: [{ name: 'mcp', description: 'MCP handler' }] }],
    ...extraOffers,
  ]);
  return {
    entities: [],
    catalog: {
      [ROOT_V1]: { id: ROOT_V1 },
      [ALT_ROOT_V1]: { id: ALT_ROOT_V1 },
      '@acme/ui@1.0.0/card/component': { id: '@acme/ui@1.0.0/card/component' },
    },
    graph: {},
    sources: [{ key: 'primary', publicBase: `${ORIGIN}/public/` }],
    privateTileHostOf: new Map([
      [ROOT_SSR_V1, 'primary'],
      [ALT_SSR_V1, 'primary'],
      [ORDERS_V1, 'primary'],
      [ORDERS_V2, 'primary'],
      [BILLING_V1, 'primary'],
      [MCP_V1, 'primary'],
    ]),
    privateLatestOf: new Map([['primary', new Map([['@acme/shop', '2.0.0']])]]),
    offers,
  };
}

class MemoryResolver extends StoreResolver {
  readonly reads = vi.fn((path: string) => {
    if (path.endsWith('.json')) return Promise.resolve(new Response('not found', { status: 404 }));
    return Promise.resolve(new Response(`export default { fetch(){ return new Response(${JSON.stringify(path)}); } }`));
  });

  constructor() {
    super(new StoreConnectors([]), storesFromSingleOrigin(ORIGIN), fetch);
  }

  override locate(ref: IArtifactRef): ILocated {
    return {
      url: `${ORIGIN}/${ref.path}`,
      integrity: ref.integrity,
      read: () => this.reads(ref.path),
    };
  }
}

function makeDeps(options: {
  readonly manifest?: ISiteManifest;
  readonly snap?: IFactoryTileDescriptor;
  readonly loader?: IWorkerLoader;
  readonly resolver?: MemoryResolver;
} = {}) {
  const manifest = options.manifest ?? makeManifest();
  const snap = options.snap ?? makeSnap();
  const resolver = options.resolver ?? new MemoryResolver();
  const materialized = new Map<string, Promise<unknown>>();
  const loader: IWorkerLoader = options.loader ?? {
    supportsContextPolicy: true,
    get: (name, factory) => {
      if (!materialized.has(name)) materialized.set(name, Promise.resolve(factory()));
      const selected = materialized.get(name)!;
      return {
        getEntrypoint: () => ({
          fetch: async () => {
            await selected;
            return new Response('ok', { status: 200 });
          },
        }),
      };
    },
  };
  const knowledge = {
    blueprintManifestFor: vi.fn().mockResolvedValue(manifest.roots),
    tileDescriptorFor: vi.fn().mockResolvedValue(snap),
    keptCatalog: vi.fn().mockReturnValue(snap.catalog),
    ignoredQueryFor: vi.fn().mockResolvedValue([]),
  } as unknown as SiteKnowledge;
  const lines = new LineRunner(loader, 'proj-1', fetch, null, knowledge);
  const deps: IGateDeps = {
    scope: 'proj-1',
    mosaicCache: null,
    knowledge,
    lines,
    blocks: { read: vi.fn().mockResolvedValue(null) } as unknown as IGateDeps['blocks'],
    engines: new LruCache<string, string>(16),
  };
  const site: ISiteAsked = {
    selector: `${ORIGIN}/`,
    registry: [],
    manager: new StoreConnectors([]),
    resolver,
    override: null,
    tab: null,
    epoch: 'e1',
    generation: manifest.generation,
    manifest,
  };
  const grants: IGrants = {
    store: () => null,
    secrets: null,
    database: null,
    actions: [],
    actionsKey: null,
    outbound: null,
    callerOutbound: null,
  };
  return { deps, site, grants, resolver, manifest, snap, lines };
}

describe('runtimeTarget selection before dispatchLine', () => {
  it('resolves stable version-free SSR targets from manifest.routes across i18n, dynamic params, and rev changes', async () => {
    const f = makeDeps();

    const home = await chooseLineFor(f.deps, { request: new Request('https://site.test/'), site: f.site, grants: f.grants, timing: new ServerTiming() });
    const homeRu = await chooseLineFor(f.deps, { request: new Request('https://site.test/ru/'), site: f.site, grants: f.grants, timing: new ServerTiming() });
    const account = await chooseLineFor(f.deps, { request: new Request('https://site.test/account'), site: f.site, grants: f.grants, timing: new ServerTiming() });
    const postA = await chooseLineFor(f.deps, { request: new Request('https://site.test/blog/alpha?utm=1'), site: f.site, grants: f.grants, timing: new ServerTiming() });
    const postB = await chooseLineFor(f.deps, { request: new Request('https://site.test/ru/blog/beta'), site: f.site, grants: f.grants, timing: new ServerTiming() });

    expect((home as ILineChosen).runtimeTarget).toEqual({ kind: 'ssr', id: 'home' });
    expect((homeRu as ILineChosen).runtimeTarget).toEqual({ kind: 'ssr', id: 'home' });
    expect((account as ILineChosen).runtimeTarget).toEqual({ kind: 'ssr', id: 'account' });
    expect((postA as ILineChosen).runtimeTarget).toEqual({ kind: 'ssr', id: 'post' });
    expect((postB as ILineChosen).runtimeTarget).toEqual({ kind: 'ssr', id: 'post' });

    // A later publication revision keeps the same stable SSR page ID.
    const nextManifest = makeManifest({
      revision: 2,
      generation: 'gen-2',
      routes: makeManifest().routes.map((r) => (r.name === 'home' ? { ...r, rev: 9, blob: 'blobs/home-r9.json' } : r)),
    });
    const f2 = makeDeps({ manifest: nextManifest });
    const homeV2 = await chooseLineFor(f2.deps, { request: new Request('https://site.test/'), site: f2.site, grants: f2.grants, timing: new ServerTiming() });
    expect((homeV2 as ILineChosen).runtimeTarget).toEqual({ kind: 'ssr', id: 'home' });
  });

  it('omits runtimeTarget for arbitrary unmatched URLs, SEO paths, preview tokens, and draft overrides', async () => {
    const f = makeDeps();

    for (const path of ['/missing-1', '/missing-2/deep', '/old', '/robots.txt', '/sitemap.xml', '/?previewToken=home.abcdef']) {
      const chosen = await chooseLineFor(f.deps, {
        request: new Request(`https://site.test${path}`),
        site: f.site,
        grants: f.grants,
        timing: new ServerTiming(),
      });
      expect(chosen).not.toBeInstanceOf(Response);
      expect((chosen as ILineChosen).runtimeTarget).toBeUndefined();
    }

    const overrideSite: ISiteAsked = {
      ...f.site,
      override: { key: 'ov-1', entries: [] } as unknown as NonNullable<ISiteAsked['override']>,
    };
    const withOverride = await chooseLineFor(f.deps, {
      request: new Request('https://site.test/'),
      site: overrideSite,
      grants: f.grants,
      timing: new ServerTiming(),
    });
    expect((withOverride as ILineChosen).runtimeTarget).toBeUndefined();
  });

  it('resolves stable version-free ServerAction and endpoint targets only when confirmed in offers', async () => {
    const f = makeDeps();
    const actionV1 = await chooseLineFor(f.deps, {
      request: new Request(`https://site.test/api/server-action/${ORDERS_V1}/create`, { method: 'POST', body: '{}' }),
      site: f.site,
      grants: f.grants,
      timing: new ServerTiming(),
    });
    const actionV2 = await chooseLineFor(f.deps, {
      request: new Request(`https://site.test/api/server-action/${ORDERS_V2}/create`, { method: 'POST', body: '{}' }),
      site: f.site,
      grants: f.grants,
      timing: new ServerTiming(),
    });
    const endpointAction = await chooseLineFor(f.deps, {
      request: new Request('https://site.test/api/orders', { method: 'POST', body: '{}' }),
      site: f.site,
      grants: f.grants,
      timing: new ServerTiming(),
    });
    const endpointHandler = await chooseLineFor(f.deps, {
      request: new Request('https://site.test/mcp', { method: 'POST', body: '{}' }),
      site: f.site,
      grants: f.grants,
      timing: new ServerTiming(),
    });
    const uncatalogedAction = await chooseLineFor(f.deps, {
      request: new Request(`https://site.test/api/server-action/${ORDERS_V1}/forgedFromUrl`, { method: 'POST', body: '{}' }),
      site: f.site,
      grants: f.grants,
      timing: new ServerTiming(),
    });

    expect((actionV1 as ILineChosen).runtimeTarget).toEqual({ kind: 'action', id: '@acme/shop/orders/create' });
    expect((actionV2 as ILineChosen).runtimeTarget).toEqual({ kind: 'action', id: '@acme/shop/orders/create' });
    expect((endpointAction as ILineChosen).runtimeTarget).toEqual({ kind: 'action', id: '@acme/shop/orders/create' });
    expect((endpointHandler as ILineChosen).runtimeTarget).toEqual({ kind: 'action', id: '@mosetta/editor/mcp/mcp' });
    expect((uncatalogedAction as ILineChosen).runtimeTarget).toBeUndefined();

    // Draft palette override must not carry a published runtimeTarget.
    const overrideSite: ISiteAsked = {
      ...f.site,
      override: { key: 'ov-1', entries: [] } as unknown as NonNullable<ISiteAsked['override']>,
    };
    const overriddenAction = await chooseLineFor(f.deps, {
      request: new Request(`https://site.test/api/server-action/${ORDERS_V1}/create`, { method: 'POST', body: '{}' }),
      site: overrideSite,
      grants: f.grants,
      timing: new ServerTiming(),
    });
    expect((overriddenAction as ILineChosen).runtimeTarget).toBeUndefined();
  });

  it('forwards runtimeTarget to dispatchLine across engine hand-over, recompose replay, and shared action bundles', async () => {
    let callIdx = 0;
    const loader: IWorkerLoader = {
      supportsContextPolicy: true,
      get: (_name, factory) => ({
        getEntrypoint: () => ({
          fetch: async () => {
            await factory();
            callIdx += 1;
            if (callIdx === 1) {
              return new Response(null, { status: 421, headers: { [SITE_ENGINE_HEADER]: ALT_SSR_V1 } });
            }
            if (callIdx === 2) {
              return new Response(JSON.stringify({ ids: ['@acme/ui@1.0.0/card/component'] }), {
                status: 409,
                headers: { [RECOMPOSE_REFS_HEADER]: '1' },
              });
            }
            return new Response('rendered', { status: 200 });
          },
        }),
      }),
    };

    const f = makeDeps({ loader });
    const req = new Request('https://site.test/blog/hello');
    const chosen = await chooseLineFor(f.deps, { request: req, site: f.site, grants: f.grants, timing: new ServerTiming() });
    const res = await runAndCacheAnswer(f.deps, {
      request: req,
      site: f.site,
      line: chosen as ILineChosen,
      grants: f.grants,
      timing: new ServerTiming(),
      waitUntil: () => undefined,
    });
    expect(res.status).toBe(200);
    // 1st call: initial engine (421 hand-over), 2nd call: alt engine (409 recompose), 3rd call: recomposed alt engine (200)
    expect(dispatchCalls).toHaveLength(3);
    expect(dispatchCalls.map((c) => c.runtimeTarget)).toEqual([
      { kind: 'ssr', id: 'post' },
      { kind: 'ssr', id: 'post' },
      { kind: 'ssr', id: 'post' },
    ]);

    // Unmatched arbitrary URLs forward no runtimeTarget into dispatchLine.
    dispatchCalls.length = 0;
    const missReq = new Request('https://site.test/random-unmatched-404');
    const missLine = await chooseLineFor(f.deps, { request: missReq, site: f.site, grants: f.grants, timing: new ServerTiming() });
    await runAndCacheAnswer(f.deps, {
      request: missReq,
      site: f.site,
      line: missLine as ILineChosen,
      grants: f.grants,
      timing: new ServerTiming(),
      waitUntil: () => undefined,
    });
    expect(dispatchCalls).toHaveLength(1);
    expect(dispatchCalls[0].runtimeTarget).toBeUndefined();

    // Two distinct actions in the same shared IActionBundle reuse one composition while forwarding distinct runtimeTargets.
    dispatchCalls.length = 0;
    const fActions = makeDeps();
    const createReq = new Request(`https://site.test/api/server-action/${ORDERS_V1}/create`, { method: 'POST', body: '{}' });
    const chargeReq = new Request(`https://site.test/api/server-action/${BILLING_V1}/charge`, { method: 'POST', body: '{}' });
    const createLine = await chooseLineFor(fActions.deps, { request: createReq, site: fActions.site, grants: fActions.grants, timing: new ServerTiming() }) as ILineChosen;
    const chargeLine = await chooseLineFor(fActions.deps, { request: chargeReq, site: fActions.site, grants: fActions.grants, timing: new ServerTiming() }) as ILineChosen;
    await runAndCacheAnswer(fActions.deps, {
      request: createReq, site: fActions.site, line: createLine, grants: fActions.grants, timing: new ServerTiming(), waitUntil: () => undefined,
    });
    const readsAfterFirst = fActions.resolver.reads.mock.calls.length;
    await runAndCacheAnswer(fActions.deps, {
      request: chargeReq, site: fActions.site, line: chargeLine, grants: fActions.grants, timing: new ServerTiming(), waitUntil: () => undefined,
    });
    expect(dispatchCalls.map((c) => c.runtimeTarget)).toEqual([
      { kind: 'action', id: '@acme/shop/orders/create' },
      { kind: 'action', id: '@acme/shop/billing/charge' },
    ]);
    // Same shared action bundle composed once (2 tiles read once each, 0 extra reads on 2nd action).
    expect(dispatchCalls[0].workerName).toBe(dispatchCalls[1].workerName);
    expect(fActions.resolver.reads.mock.calls.filter(([path]) => !path.endsWith('.json'))).toHaveLength(2);
    expect(fActions.resolver.reads).toHaveBeenCalledTimes(readsAfterFirst);
  });

  it('keeps LineRunner.runLine backwards compatible while forwarding optional runtimeTarget', async () => {
    const f = makeDeps();
    const code = 'export default { fetch(){ return new Response("ok"); } }';
    const iso = {
      cacheId: `sa:${ORDERS_V1}`,
      modules: { [ISOLATE_ENTRY_MODULE]: { store: 'provider-private' as const, path: 'orders.js', integrity: await sriOf(code) } },
    };
    const resolver = new MemoryResolver();
    resolver.reads.mockImplementation((path: string) => (
      path.endsWith('.json')
        ? Promise.resolve(new Response('not found', { status: 404 }))
        : Promise.resolve(new Response(code))
    ));
    const req = new Request(`https://site.test/api/server-action/${ORDERS_V1}/create`, { method: 'POST', body: '{}' });

    const r1 = await f.lines.runLine(iso, req, resolver, 'sel', 'e1', [], f.grants);
    const r2 = await f.lines.runLine(iso, req, resolver, 'sel', 'e1', [], f.grants, null, null, null, null, { kind: 'action', id: '@acme/shop/orders/create' });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(dispatchCalls[0].runtimeTarget).toBeUndefined();
    expect(dispatchCalls[1].runtimeTarget).toEqual({ kind: 'action', id: '@acme/shop/orders/create' });
  });
});
