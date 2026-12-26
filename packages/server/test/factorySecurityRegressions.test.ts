import { describe, expect, it, vi } from 'vitest';
import { DEGRADED_HEADER, ISOLATE_ENTRY_MODULE, RECOMPOSE_REFS_HEADER, SITE_ENGINE_HEADER } from '@mosetta/router/core';
import type { ILineInstruction } from '@mosetta/router/core';
import { StoreConnectors } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { RequestTrace } from '@mosetta/telemetry-core';
import { actionBundleFor } from '../src/factory/actionBundle';
import { isServerActionResponseCacheable, mayShareServerAction } from '../src/factory/actionCache';
import { RETIRED_VERSIONS_HEADER } from '../src/factory/actionVersionGate';
import { mergeSiteCatalogs } from '../src/factory/catalogLoader';
import { runAndCacheAnswer } from '../src/factory/gateAnswer';
import { chooseLineFor } from '../src/factory/gateRouting';
import type { IGateDeps, ILineChosen, ISiteAsked } from '../src/factory/gateRouting';
import { LineRunner } from '../src/factory/lineRunner';
import { StoreResolver, sriOf } from '../src/factory/shared';
import type { IGrants } from '../src/factory/shared';
import { SiteKnowledge } from '../src/factory/siteKnowledge';
import { withPageVariants } from '../src/factory/variantGate';
import type { IVariantVisit } from '../src/factory/variantGate';
import { VariantPassportCodec } from '../src/factory/variantPassport';
import { LruCache } from '../src/internal/lruCache';
import { artifactPath } from '../src/router/closure';
import { ServerTiming } from '../src/serverTiming';
import { DISABLED_DISTRIBUTIONS_HEADER } from '../src/siteComposition';
import type { IResponseCache, IWorkerLoader } from '../src/types';

function makeResponseCache(): IResponseCache & { entries: Map<string, Response>; putCalls: number } {
  const entries = new Map<string, Response>();
  const cache = {
    entries,
    putCalls: 0,
    match: (req: Request) => Promise.resolve(entries.get(req.url)?.clone()),
    put: (req: Request, res: Response) => {
      cache.putCalls += 1;
      entries.set(req.url, res.clone());
      return Promise.resolve();
    },
  };
  return cache;
}

describe('PM-0144 / PM-0145 / PM-0146 FactoryGate security & pooling regressions', () => {
  describe('PM-0144: decentralized @mosetta/* sys: pooling and primary-host collision guard', () => {
    it('marks decentralized first-party @mosetta/* palettes as trustedSystem while keeping external/overlay/custom palettes isolated', async () => {
      const editorId = '@mosetta/editor@0.0.170/content/server';
      const mediaId = '@mosetta/media-library@0.0.40/upload/server';
      const spoofId = '@mosetta/spoofed@1.0.0/evil/server';
      const customId = '@acme/shop@1.0.0/cart/server';
      const registry: IStoreConnector[] = [
        { name: 'platform-pub', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.mosetta.dev/projects/platform/' } },
        { name: 'platform-priv', store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://private.mosetta.dev/projects/platform/' } },
        { name: 'editor-pub', source: 'editor', palettes: ['@mosetta/editor'], store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.mosetta.dev/projects/editor/' } },
        { name: 'editor-priv', source: 'editor', palettes: ['@mosetta/editor'], store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://private.mosetta.dev/projects/editor/' } },
        { name: 'media-pub', source: 'media', palettes: ['@mosetta/media-library'], store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.mosetta.dev/projects/media/' } },
        { name: 'media-priv', source: 'media', palettes: ['@mosetta/media-library'], store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://code.mosetta.dev/projects/media/private/' } },
        { name: 'shop-pub', source: 'shop', palettes: ['@acme/shop'], store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.mosetta.dev/projects/shop/' } },
        { name: 'shop-priv', source: 'shop', palettes: ['@acme/shop'], store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://private.mosetta.dev/projects/shop/' } },
        { name: 'ext-pub', source: 'ext/evil', palettes: ['@mosetta/spoofed'], store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://evil.example/public/' } },
        { name: 'ext-priv', source: 'ext/evil', palettes: ['@mosetta/spoofed'], store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://evil.example/private/' } },
      ];
      const files = new Map<string, unknown>([
        ['https://code.mosetta.dev/projects/platform/index.json', { version: 1, palettes: {} }],
        ['https://private.mosetta.dev/projects/platform/index.json', { version: 1, palettes: {} }],
        ['https://code.mosetta.dev/projects/editor/index.json', { version: 1, palettes: { '@mosetta/editor': { latest: '0.0.170', versions: ['0.0.170'] } } }],
        ['https://code.mosetta.dev/projects/editor/@mosetta/editor@0.0.170/manifest.json', { version: 1, pkg: '@mosetta/editor', release: '0.0.170', entities: [] }],
        ['https://private.mosetta.dev/projects/editor/index.json', { version: 1, palettes: { '@mosetta/editor': { latest: '0.0.170', versions: ['0.0.170'] } } }],
        ['https://private.mosetta.dev/projects/editor/@mosetta/editor@0.0.170/manifest.json', {
          version: 1, pkg: '@mosetta/editor', release: '0.0.170', entities: [{ id: editorId, integrity: 'sha256-ed', assets: [], dependencies: [] }],
        }],
        ['https://code.mosetta.dev/projects/media/index.json', { version: 1, palettes: { '@mosetta/media-library': { latest: '0.0.40', versions: ['0.0.40'] } } }],
        ['https://code.mosetta.dev/projects/media/@mosetta/media-library@0.0.40/manifest.json', { version: 1, pkg: '@mosetta/media-library', release: '0.0.40', entities: [] }],
        ['https://code.mosetta.dev/projects/media/private/index.json', { version: 1, palettes: { '@mosetta/media-library': { latest: '0.0.40', versions: ['0.0.40'] } } }],
        ['https://code.mosetta.dev/projects/media/private/@mosetta/media-library@0.0.40/manifest.json', {
          version: 1, pkg: '@mosetta/media-library', release: '0.0.40', entities: [{ id: mediaId, integrity: 'sha256-md', assets: [], dependencies: [] }],
        }],
        ['https://code.mosetta.dev/projects/shop/index.json', { version: 1, palettes: { '@acme/shop': { latest: '1.0.0', versions: ['1.0.0'] } } }],
        ['https://code.mosetta.dev/projects/shop/@acme/shop@1.0.0/manifest.json', { version: 1, pkg: '@acme/shop', release: '1.0.0', entities: [] }],
        ['https://private.mosetta.dev/projects/shop/index.json', { version: 1, palettes: { '@acme/shop': { latest: '1.0.0', versions: ['1.0.0'] } } }],
        ['https://private.mosetta.dev/projects/shop/@acme/shop@1.0.0/manifest.json', {
          version: 1, pkg: '@acme/shop', release: '1.0.0', entities: [{ id: customId, integrity: 'sha256-sh', assets: [], dependencies: [] }],
        }],
        ['https://evil.example/public/index.json', { version: 1, palettes: { '@mosetta/spoofed': { latest: '1.0.0', versions: ['1.0.0'] } } }],
        ['https://evil.example/public/@mosetta/spoofed@1.0.0/manifest.json', { version: 1, pkg: '@mosetta/spoofed', release: '1.0.0', entities: [] }],
        ['https://evil.example/private/index.json', { version: 1, palettes: { '@mosetta/spoofed': { latest: '1.0.0', versions: ['1.0.0'] } } }],
        ['https://evil.example/private/@mosetta/spoofed@1.0.0/manifest.json', {
          version: 1, pkg: '@mosetta/spoofed', release: '1.0.0', entities: [{ id: spoofId, integrity: 'sha256-ev', assets: [], dependencies: [] }],
        }],
      ]);
      const fetchImpl: typeof fetch = (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const body = files.get(url);
        return Promise.resolve(body ? Response.json(body) : new Response(null, { status: 404 }));
      };
      const merged = await mergeSiteCatalogs({
        manager: new StoreConnectors(registry, fetchImpl),
        registry,
        selector: 'demo',
        override: null,
      });
      expect(merged).not.toBeNull();
      expect(actionBundleFor(editorId, merged!.snap)?.trustedSystem).toBe(true);
      expect(actionBundleFor(mediaId, merged!.snap)?.trustedSystem).toBe(true);
      expect(actionBundleFor(customId, merged!.snap)?.trustedSystem).toBe(false);
      expect(actionBundleFor(spoofId, merged!.snap)?.trustedSystem).toBe(false);
    });

    it('does not narrow an unrestricted primary host catalog when a secondary entry specifies source="host" with palettes', async () => {
      const sysComp = '@mosetta/ui@1.0.0/page/component';
      const registry: IStoreConnector[] = [
        { name: 'platform-pub', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.mosetta.dev/projects/platform/' } },
        { name: 'platform-priv', store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://private.mosetta.dev/projects/platform/' } },
        { name: 'colliding-pub', source: 'host', palettes: ['@user/pkg'], store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.mosetta.dev/projects/host/' } },
      ];
      const files = new Map<string, unknown>([
        ['https://code.mosetta.dev/projects/platform/index.json', { version: 1, palettes: { '@mosetta/ui': { latest: '1.0.0', versions: ['1.0.0'] } } }],
        ['https://code.mosetta.dev/projects/platform/@mosetta/ui@1.0.0/manifest.json', {
          version: 1, pkg: '@mosetta/ui', release: '1.0.0', entities: [{ id: sysComp, assets: [], dependencies: [] }],
        }],
        ['https://private.mosetta.dev/projects/platform/index.json', { version: 1, palettes: {} }],
      ]);
      const fetchImpl: typeof fetch = (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const body = files.get(url);
        return Promise.resolve(body ? Response.json(body) : new Response(null, { status: 404 }));
      };
      const merged = await mergeSiteCatalogs({
        manager: new StoreConnectors(registry, fetchImpl),
        registry,
        selector: 'demo',
        override: null,
      });
      expect(merged?.snap.catalog[sysComp]).toBeDefined();
    });
  });

  describe('PM-0145: draft override engine poisoning, cache.server poisoning, and POST ?previewToken bypass', () => {
    it('does not poison shared live deps.engines when a draft palette override triggers engine hand-over', async () => {
      const liveEngine = '@acme/site@1.0.0/root/ssr';
      const draftEngine = '@acme/blog@0.0.0-draft.7/root/ssr';
      const engines = new LruCache<string, string>(32);
      const manifest = {
        version: 1 as const,
        revision: 1,
        generation: 'gen-1',
        config: {},
        icon: null,
        routes: [{ pattern: '/blog', name: 'blog', rev: 1, blob: 'blobs/a.json' }],
        gone: [],
        prefabs: {},
        roots: { v: 1 as const, pages: { blog: { root: '@acme/site@1.0.0/root/component', refs: [] } }, prefabs: {} },
      };
      const liveSnap = {
        entities: [],
        catalog: { '@acme/site@1.0.0/root/component': { id: '@acme/site@1.0.0/root/component' } },
        graph: new Map(),
        sources: [{ key: 'host', publicBase: 'https://code.test/' }],
        privateTileHostOf: new Map([[liveEngine, 'host']]),
        privateCatalog: { [liveEngine]: { id: liveEngine, integrity: 'sha256-live' } },
      };
      const overrideSnap = {
        ...liveSnap,
        privateTileHostOf: new Map([[liveEngine, 'host'], [draftEngine, '@acme/blog/drafts/draft-7']]),
        privateCatalog: {
          [liveEngine]: { id: liveEngine, integrity: 'sha256-live' },
          [draftEngine]: { id: draftEngine, integrity: 'sha256-draft' },
        },
        overrides: { '@acme/blog/root': '0.0.0-draft.7' },
      };
      const runLearning = vi.fn().mockImplementation((opts: { iso: ILineInstruction; flags: { engine?: string | null } }) => {
        if (!opts.flags.engine && opts.iso.cacheId.includes('+o:')) {
          return Promise.resolve(new Response(null, { status: 200, headers: { [SITE_ENGINE_HEADER]: draftEngine } }));
        }
        return Promise.resolve(new Response(`rendered:${opts.iso.modules[ISOLATE_ENTRY_MODULE].path}`, {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }));
      });
      const deps = {
        scope: 'proj-1',
        mosaicCache: null,
        knowledge: {
          blueprintManifestFor: () => Promise.resolve(manifest.roots),
          tileDescriptorFor: (q: { override?: { key: string } | null }) => Promise.resolve(q.override ? overrideSnap : liveSnap),
          ignoredQueryFor: () => Promise.resolve([]),
        },
        lines: { runLearning },
        blocks: {},
        engines,
      } as unknown as IGateDeps;
      const registry: IStoreConnector[] = [
        { name: 'pub', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.test/' } },
      ];
      const baseSite = {
        selector: 'sel',
        registry,
        manager: new StoreConnectors(registry),
        resolver: {} as StoreResolver,
        tab: null,
        epoch: 'ep1',
        generation: 'gen-1',
        manifest,
      };
      const grants = { viewKey: null } as unknown as IGrants;

      // 1) Editor visits live /blog with draft palette override (preview=false) -> hand-over to draftEngine
      const overrideSite: ISiteAsked = {
        ...baseSite,
        override: { key: 'ov-1', rules: [{ namespace: '@acme/blog', draft: 'draft-7' }] },
      };
      const overrideReq = new Request('https://demo.mosetta.dev/blog');
      const overrideLine = await chooseLineFor(deps, { request: overrideReq, site: overrideSite, grants, timing: new ServerTiming() });
      expect(overrideLine instanceof Response).toBe(false);
      const overrideRes = await runAndCacheAnswer(deps, {
        request: overrideReq,
        site: overrideSite,
        line: overrideLine as ILineChosen,
        grants,
        timing: new ServerTiming(),
        waitUntil: () => undefined,
      });
      expect(overrideRes.status).toBe(200);
      expect(await overrideRes.text()).toContain('0.0.0-draft.7');

      // 2) Anonymous live visitor visits /blog (override=null) -> MUST route to liveEngine, never draftEngine!
      const liveSite: ISiteAsked = { ...baseSite, override: null };
      const liveReq = new Request('https://demo.mosetta.dev/blog');
      const liveLine = await chooseLineFor(deps, { request: liveReq, site: liveSite, grants, timing: new ServerTiming() });
      expect(liveLine instanceof Response).toBe(false);
      expect((liveLine as ILineChosen).iso.modules[ISOLATE_ENTRY_MODULE].path).toBe(artifactPath(liveEngine));
      expect(engines.peek('proj-1|sel:ep1:live:/blog')).toBeUndefined();
    });

    it('prevents HEAD poisoning, GET query collisions, and respects Cache-Control: private/no-store/no-cache and Vary on cache.server', async () => {
      const cache = makeResponseCache();
      let calls = 0;
      const runLearning = vi.fn().mockImplementation((opts: { replay: (f: Record<string, unknown>) => Request }) => {
        calls += 1;
        const req = opts.replay({});
        if (req.method === 'HEAD') return Promise.resolve(new Response(null, { status: 200 }));
        const url = new URL(req.url);
        const mode = url.searchParams.get('mode');
        if (mode === 'private') {
          return Promise.resolve(Response.json({ call: calls }, { headers: { 'cache-control': 'private, no-store' } }));
        }
        if (mode === 'vary') {
          return Promise.resolve(Response.json({ call: calls }, { headers: { vary: 'Accept' } }));
        }
        return Promise.resolve(Response.json({ call: calls, q: url.searchParams.get('q') }));
      });

      const run = async (request: Request, actionCache = { server: { ttlSec: 300 }, client: { ttlSec: 60 } }) => {
        const pending: Promise<unknown>[] = [];
        const deps = {
          scope: 'proj-1',
          mosaicCache: cache,
          knowledge: { keptCatalog: () => ({}) },
          lines: { runLearning },
          blocks: {},
          engines: new LruCache<string, string>(10),
        } as unknown as IGateDeps;
        const iso: ILineInstruction = {
          cacheId: 'sa:@acme/rates@1.0.0/fx/server',
          modules: { [ISOLATE_ENTRY_MODULE]: { store: 'provider-private', path: 'fx.js', integrity: 'sha256-fx' } },
          data: {},
        };
        const line: ILineChosen = {
          iso,
          url: new URL(request.url),
          preview: false,
          isPrivate: false,
          address: 'demo',
          disabled: [],
          vouched: null,
          block: null,
          endpointWord: null,
          actionName: 'getRates',
          actionCache,
        };
        const res = await runAndCacheAnswer(deps, {
          request,
          site: { selector: 'sel', registry: [], manager: {}, resolver: {}, override: null, tab: null, epoch: 'e1', generation: null } as unknown as ISiteAsked,
          line,
          grants: { viewKey: null } as IGrants,
          timing: new ServerTiming(),
          waitUntil: (p) => {
            pending.push(p);
          },
          telemetry: { trace: new RequestTrace({ traceId: 't1', service: 'gate', operation: request.method }) },
        });
        await Promise.all(pending);
        return res;
      };

      // 1) HEAD must not poison empty POST
      const headRes = await run(new Request('https://demo.mosetta.dev/api/server-action/@acme/rates@1.0.0/fx/server/getRates', { method: 'HEAD' }));
      expect(headRes.status).toBe(200);
      expect(cache.putCalls).toBe(0);
      const postRes = await run(new Request('https://demo.mosetta.dev/api/server-action/@acme/rates@1.0.0/fx/server/getRates', { method: 'POST', body: '' }));
      expect(await postRes.json()).toEqual({ call: 2, q: null });

      // 2) GET ?q=1 and GET ?q=2 must not collide
      const get1 = await run(new Request('https://demo.mosetta.dev/api/server-action/@acme/rates@1.0.0/fx/server/getRates?q=1', { method: 'GET' }));
      expect(await get1.json()).toEqual({ call: 3, q: '1' });
      const get2 = await run(new Request('https://demo.mosetta.dev/api/server-action/@acme/rates@1.0.0/fx/server/getRates?q=2', { method: 'GET' }));
      expect(await get2.json()).toEqual({ call: 4, q: '2' });

      // 3) Response with Cache-Control: private, no-store must NOT be cached (nor overwritten to max-age=60)
      const priv1 = await run(new Request('https://demo.mosetta.dev/api/server-action/@acme/rates@1.0.0/fx/server/getRates?mode=private', { method: 'POST', body: '{}' }));
      expect(priv1.headers.get('cache-control')).toBe('private, no-store');
      expect(await priv1.json()).toEqual({ call: 5 });
      const priv2 = await run(new Request('https://demo.mosetta.dev/api/server-action/@acme/rates@1.0.0/fx/server/getRates?mode=private', { method: 'POST', body: '{}' }));
      expect(await priv2.json()).toEqual({ call: 6 });

      // 4) Response with Vary: Accept must NOT be cached
      const vary1 = await run(new Request('https://demo.mosetta.dev/api/server-action/@acme/rates@1.0.0/fx/server/getRates?mode=vary', { method: 'POST', body: '{}' }));
      expect(await vary1.json()).toEqual({ call: 7 });
      const vary2 = await run(new Request('https://demo.mosetta.dev/api/server-action/@acme/rates@1.0.0/fx/server/getRates?mode=vary', { method: 'POST', body: '{}' }));
      expect(await vary2.json()).toEqual({ call: 8 });

      expect(isServerActionResponseCacheable(new Response('ok', { headers: { 'cache-control': 'no-cache' } }))).toBe(false);
      expect(isServerActionResponseCacheable(new Response('ok', { headers: { vary: 'Accept-Encoding' } }))).toBe(true);
      expect(isServerActionResponseCacheable(new Response('ok', { headers: { [DEGRADED_HEADER]: '1' } }))).toBe(false);
    });

    it('does not treat POST ?previewToken=1 as preview mode (preserves cache.server and POST endpoint routing)', async () => {
      const moduleId = '@acme/rates@1.0.0/fx/server';
      const manifest = {
        version: 1 as const,
        revision: 1,
        generation: 'g1',
        config: {},
        icon: null,
        routes: [{ pattern: '/api/rates', name: 'ratesApi', rev: 1, blob: 'blobs/r.json', endpoint: 'action' as const }],
        gone: [],
        prefabs: {},
        roots: {
          v: 1 as const,
          pages: { ratesApi: { refs: [], endpoint: { pattern: '/api/rates', kind: 'action' as const, module: moduleId, action: 'getRates' } } },
          prefabs: {},
        },
      };
      const snap = {
        entities: [],
        catalog: {},
        graph: new Map(),
        sources: [{ key: 'host', publicBase: 'https://code.test/' }],
        privateTileHostOf: new Map([[moduleId, 'host']]),
        privateLatestOf: new Map([['host', new Map([['@acme/rates', '1.0.0']])]]),
        privateCatalog: { [moduleId]: { id: moduleId, integrity: 'sha256-fx' } },
        offers: new Map([[moduleId, { actions: [{ name: 'getRates', capabilities: [], cache: { server: { ttlSec: 300 } } }], handlers: [] }]]),
      };
      const registry: IStoreConnector[] = [
        { name: 'pub', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.test/' } },
      ];
      const deps = {
        scope: 'proj-1',
        mosaicCache: null,
        knowledge: {
          blueprintManifestFor: () => Promise.resolve(manifest.roots),
          tileDescriptorFor: () => Promise.resolve(snap),
          ignoredQueryFor: () => Promise.resolve([]),
        },
        lines: {},
        blocks: {},
        engines: new LruCache<string, string>(10),
      } as unknown as IGateDeps;
      const site: ISiteAsked = {
        selector: 'sel',
        registry,
        manager: new StoreConnectors(registry),
        resolver: {} as StoreResolver,
        override: null,
        tab: null,
        epoch: 'e1',
        generation: 'g1',
        manifest,
      };
      const grants = { viewKey: null, actions: [] } as unknown as IGrants;

      const endpointLine = await chooseLineFor(deps, {
        request: new Request('https://demo.mosetta.dev/api/rates?previewToken=1', { method: 'POST', body: '{}' }),
        site,
        grants,
        timing: new ServerTiming(),
      });
      expect(endpointLine instanceof Response).toBe(false);
      const chosen = endpointLine as ILineChosen;
      expect(chosen.preview).toBe(false);
      expect(chosen.iso.cacheId).toBe(`sa:${moduleId}`);
      expect(mayShareServerAction({ line: chosen, hasOverride: false, hasViewKey: false, method: 'POST' })).toBe(true);
    });
  });

  describe('PM-0146: LineRunner.learnedModules catalog/SRI/disabled enforcement & variantGate RETIRED_VERSIONS', () => {
    it('rejects uncataloged and disabled recompose-refs in LineRunner.learnedModules (never fetches with integrity: undefined)', async () => {
      const evilId = '@disabled/evil@1.0.0/tile/component';
      const disabledId = '@acme/off@1.0.0/card/component';
      const allowedId = '@acme/ok@1.0.0/card/component';
      const fetchedUrls: Array<{ url: string; integrity?: string }> = [];

      const knowledge = {
        keptCatalog: vi.fn().mockReturnValue({
          [disabledId]: { id: disabledId, integrity: 'sha256-off' },
          [allowedId]: { id: allowedId, integrity: 'sha256-ok' },
        }),
        tileDescriptorFor: vi.fn().mockResolvedValue(null),
      } as unknown as SiteKnowledge;

      const loader: IWorkerLoader = {
        get: (_name, factory) => ({
          getEntrypoint: () => ({
            fetch: async (req: Request) => {
              const built = await factory();
              if (!req.headers.has('x-mosetta-recomposed')) {
                return new Response(JSON.stringify({ ids: [evilId, disabledId, allowedId] }), {
                  status: 200,
                  headers: { [RECOMPOSE_REFS_HEADER]: '1' },
                });
              }
              return Response.json({ loaded: Object.keys(built.modules).sort() });
            },
          }),
        }),
      };

      const runner = new LineRunner(loader, 'proj-1', fetch, null, knowledge);
      vi.spyOn(runner, 'compose').mockResolvedValue({ [ISOLATE_ENTRY_MODULE]: 'export default {}' });
      vi.spyOn(runner, 'artifact').mockImplementation((located) => {
        fetchedUrls.push({ url: located.url, integrity: located.integrity });
        return Promise.resolve('export default {}');
      });

      const resolver = {
        locate: (ref: { path: string; integrity?: string; provider?: string }) => ({
          url: `https://pub.test/${ref.path}`,
          integrity: ref.integrity,
          headers: {},
          read: () => Promise.resolve(new Response('export default {}', { headers: { 'content-type': 'application/javascript' } })),
        }),
      } as unknown as StoreResolver;

      const rootIntegrity = await sriOf('export default {}');
      const iso: ILineInstruction = {
        cacheId: 'site:@acme/site@1.0.0/root/ssr:h1',
        modules: { [ISOLATE_ENTRY_MODULE]: { store: 'provider-private', path: 'root.js', integrity: rootIntegrity } },
        data: { DISABLED_NAMESPACES: ['@acme/off'] },
      };

      const res = await runner.runLearning({
        iso,
        replay: (flags) => new Request('https://demo.test/', {
          headers: {
            [DISABLED_DISTRIBUTIONS_HEADER]: '@acme/off',
            ...(flags.recomposed ? { 'x-mosetta-recomposed': '1' } : {}),
          },
        }),
        flags: {},
        resolver,
        selector: 'sel',
        epoch: 'e1',
        registry: [],
        grants: { store: () => null, secrets: null, database: null, telemetry: null, actions: [], actionsKey: null, outbound: null, callerOutbound: null, viewKey: null },
        timing: new ServerTiming(),
      });
      expect(res.status).toBe(200);
      const data = await res.json() as { loaded: string[] };
      expect(fetchedUrls).toEqual([{ url: `https://pub.test/${artifactPath(allowedId)}`, integrity: 'sha256-ok' }]);
      expect(data.loaded).toContain(`${allowedId}.js`);
      expect(data.loaded).not.toContain(`${evilId}.js`);
      expect(data.loaded).not.toContain(`${disabledId}.js`);
    });

    it('reloads catalog on keptCatalog LRU eviction so SRI integrity and provider are preserved (never stripped)', async () => {
      const extId = '@acme/ext@1.0.0/widget/component';
      const fetched: Array<{ url: string; integrity?: string }> = [];
      const knowledge = {
        keptCatalog: vi.fn().mockReturnValue({}),
        tileDescriptorFor: vi.fn().mockResolvedValue({
          catalog: { [extId]: { id: extId, integrity: 'sha256-ext', provider: 'acme' } },
        }),
      } as unknown as SiteKnowledge;
      const runner = new LineRunner(null, 'proj-1', fetch, null, knowledge);
      vi.spyOn(runner, 'artifact').mockImplementation((located) => {
        fetched.push({ url: located.url, integrity: located.integrity });
        return Promise.resolve('export default {}');
      });
      const resolver = {
        locate: (ref: { path: string; integrity?: string; provider?: string }) => ({
          url: `https://${ref.provider ?? 'host'}.test/${ref.path}`,
          integrity: ref.integrity,
          headers: {},
        }),
      } as unknown as StoreResolver;

      const out = await runner.learnedModules({
        key: 'k1',
        resolver,
        epoch: 'e1',
        catalogAt: 'sel',
        manager: {} as StoreConnectors,
        registry: [],
        selector: 'sel',
      }, { ids: [extId], key: null });

      expect(out?.ids).toEqual([extId]);
      expect(fetched).toEqual([{ url: `https://acme.test/${artifactPath(extId)}`, integrity: 'sha256-ext' }]);
    });

    it('blocks emergency-retired variant selectors and forwards x-mosetta-retired-versions in variantGate', async () => {
      const retiredProvider = '@acme/exp@1.0.0/ab/server';
      const activeProvider = '@acme/other@2.0.0/ab/server';
      const seenRetiredHeaders: Array<string | null> = [];
      const invokedUrls: string[] = [];
      const invoke = vi.fn().mockImplementation((actionReq: Request) => {
        invokedUrls.push(actionReq.url);
        seenRetiredHeaders.push(actionReq.headers.get(RETIRED_VERSIONS_HEADER));
        return Promise.resolve(Response.json({
          variants: { '@acme/other:promo': { branch: 'B', ttlSec: 60 } },
        }));
      });
      const offers = new Map([
        [retiredProvider, { actions: [{ name: 'pick', provides: ['mosetta.variant.selector'] }], handlers: [] }],
        [activeProvider, { actions: [{ name: 'pick', provides: ['mosetta.variant.selector'] }], handlers: [] }],
      ]);
      const deps = {
        scope: 'proj-1',
        knowledge: { tileDescriptorFor: vi.fn().mockResolvedValue({ offers }) },
      } as unknown as IGateDeps;
      const visit: IVariantVisit = { env: { VARIANT_SECRET: 'secret' } };
      const request = new Request('https://demo.mosetta.dev/landing', {
        headers: { [RETIRED_VERSIONS_HEADER]: '@acme/exp@1.0.0' },
      });
      const line = {
        url: new URL(request.url),
        variantIds: ['@acme/exp:hero', '@acme/other:promo'],
        disabled: [],
      } as unknown as ILineChosen;

      const resolved = await withPageVariants(deps, {
        request,
        site: { selector: 'tenant' } as ISiteAsked,
        line,
        visit,
        codec: new VariantPassportCodec(),
        invoke,
      });

      expect(invokedUrls).toHaveLength(1);
      expect(invokedUrls[0]).toContain('@acme/other@2.0.0/ab/server/pick');
      expect(invokedUrls[0]).not.toContain('@acme/exp@1.0.0');
      expect(seenRetiredHeaders).toEqual(['@acme/exp@1.0.0']);
      expect(resolved.variants).toBe('@acme/other:promo=B');
    });
  });
});
