import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEGRADED_HEADER, SITE_ENGINE_HEADER } from '@mosetta/router/core';
import type { ILineInstruction } from '@mosetta/router/core';
import { PROJECT_ACCESS_HEADER } from '@mosetta/server-action/access';
import { BLOCK_HEADER, ENDPOINT_HEADER, IDENTITY_HEADER, SERVICE_CALL_HEADER, SITE_HEADER } from '@mosetta/server-action/core';
import { MANIFEST_PATH } from '@mosetta/content/manifest';
import { GONE_PREFIX, PUBLISHED_PREFIX } from '@mosetta/content/paths';
import { ROOTS_PATH } from '@mosetta/content/roots';
import type { TModuleFactory, TFactoryRegistry } from '@mosetta/runtime/loader';
import type { ConnectorHandle } from '@mosetta/stores';
import { RequestTrace, TRACE_ID_HEADER } from '@mosetta/telemetry-core';
import type { ITelemetryEvent } from '@mosetta/telemetry-core';
import { contentObject, devPathOf, handleContent, listContentKeys } from '../src/devContent';
import type { IContentEnv, IFetcher } from '../src/devContentManifest';
import { runAndCacheAnswer } from '../src/factory/gateAnswer';
import type { IGateDeps, ILineChosen, ISiteAsked } from '../src/factory/gateRouting';
import { appendTelemetryScript, applyGateTelemetry, createTelemetryGrant, serveFavicon, serviceHandOver } from '../src/factory/gateTelemetry';
import type { IFactoryTelemetry } from '../src/factory/gateTelemetry';
import { BLOCK_WORD_MAX, handOverRecord, MATCHED_PAGE_HEADER, MATCHED_ROUTE_HEADER } from '../src/factory/shared';
import type { IGrants } from '../src/factory/shared';
import { LruCache } from '../src/internal/lruCache';
import { SITE_ICON_HEADER } from '../src/seo';
import { ServerTiming } from '../src/serverTiming';
import { ACTION_ROUTE_PREFIX, CACHE_KEY_PARAM } from '../src/siteComposition';
import { ClosureLinker, createTileDescriptorLoader, heldModuleOf, linkIdsOf, tileHostBasesOf } from '../src/ssr/closureLinker';
import { readPreviewDocument, renderPreviewDocument } from '../src/ssr/previewLoader';
import type { IHeldModule, ISsrBinding } from '../src/ssr/types';
import type { IBlueprint, IResponseCache } from '../src/types';

afterEach(() => {
  vi.restoreAllMocks();
});

function createMemoryFetcher(files: Record<string, unknown>): IFetcher {
  const store = new Map<string, string>();
  for (const [k, v] of Object.entries(files)) {
    store.set(k, typeof v === 'string' ? v : JSON.stringify(v));
  }
  const listDir = (prefix: string): Array<{ name: string; type: 'file' | 'directory' }> => {
    const seen = new Map<string, 'file' | 'directory'>();
    for (const key of store.keys()) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (!rest) continue;
      const slash = rest.indexOf('/');
      if (slash === -1) {
        seen.set(rest, 'file');
      } else {
        seen.set(rest.slice(0, slash), 'directory');
      }
    }
    return [...seen.entries()].map(([name, type]) => ({ name, type }));
  };
  return {
    async fetch(input, init) {
      const req = input instanceof Request ? input : new Request(input, init);
      const rel = new URL(req.url).pathname.replace(/^\/+/, '');
      if (req.method === 'PUT') {
        store.set(rel, await req.text());
        return new Response('ok', { status: 200 });
      }
      if (req.method === 'DELETE') {
        const existed = store.delete(rel);
        return new Response(existed ? 'deleted' : 'missing', { status: existed ? 200 : 404 });
      }
      if (rel === '' || rel.endsWith('/')) {
        return new Response(JSON.stringify(listDir(rel)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const data = store.get(rel);
      if (data === undefined) return new Response('not found', { status: 404 });
      return new Response(data, {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'content-length': String(new TextEncoder().encode(data).byteLength),
          'last-modified': 'Tue, 08 Dec 2026 00:00:00 GMT',
        },
      });
    },
  };
}

const PAGE_REF = '@mosetta/editor@1.0.0/page';
const PAGE_ID = `${PAGE_REF}/component`;
const TILE_ID = '@acme/docs@1.0.0/article/component';

function pageRegistry(factory: TModuleFactory, tile?: TModuleFactory): TFactoryRegistry {
  return { [PAGE_ID]: [factory, []], ...(tile ? { [TILE_ID]: [tile, []] } : {}) };
}

function pageLinker(registry: TFactoryRegistry, label = 'single'): ClosureLinker {
  return new ClosureLinker({
    registry,
    binding: { substitutions: { react: { label } }, renderShell: vi.fn() },
    base: 'https://cdn.test/',
    versions: undefined,
  });
}

describe('ssr/closureLinker', () => {
  it('keeps simultaneous renders on the same tile ID bound to their own linker', async () => {
    const registry = pageRegistry((require, exports) => {
      exports.Component = () => null;
      exports.react = require('deps/react@19.0.0');
    });
    const first = pageLinker(registry, 'first');
    const pending = first.link([PAGE_ID], PAGE_REF);
    const second = pageLinker(registry, 'second');
    const [left, right] = await Promise.all([pending, second.link([PAGE_ID], PAGE_REF)]);
    expect(left.holder.getModule(PAGE_REF)?.module).toMatchObject({ react: { label: 'first' } });
    expect(right.holder.getModule(PAGE_REF)?.module).toMatchObject({ react: { label: 'second' } });
    expect(globalThis).not.toHaveProperty('__mosettaModules__');
  });

  it('retries a transient factory failure without mutating an earlier render', async () => {
    let calls = 0;
    const registry = pageRegistry((_, exports) => {
      exports.Component = () => null;
    }, (_, exports) => {
      if (++calls === 1) throw new Error('transient tile failure');
      exports.content = 'article';
    });
    const linker = pageLinker(registry);
    const ids = [PAGE_ID, TILE_ID];
    const [failed, retried] = await Promise.all([linker.link(ids, PAGE_REF), linker.link(ids, PAGE_REF)]);
    expect(failed.holder.getModule(TILE_ID)?.error).toMatchObject({
      appErrorType: 'SSR_TILE_LINK_FAILED',
      details: { reference: TILE_ID },
      parentError: { message: 'transient tile failure' },
    });
    expect(retried.holder.getModule(TILE_ID)?.module).toEqual({ content: 'article' });
    expect((await linker.link(ids, PAGE_REF)).app).toBe(retried.app);
    expect(calls).toBe(2);
  });

  it('surfaces a broken root with its reference and recovers on the next request', async () => {
    let calls = 0;
    const registry = pageRegistry((_, exports) => {
      if (++calls === 1) throw new Error('transient root failure');
      exports.Component = () => null;
    });
    const linker = pageLinker(registry);
    await expect(linker.link([PAGE_ID], PAGE_REF)).rejects.toMatchObject({
      appErrorType: 'SSR_TILE_LINK_FAILED',
      details: { reference: PAGE_ID },
      parentError: { message: 'transient root failure' },
    });
    expect((await linker.link([PAGE_ID], PAGE_REF)).app?.Component).toBeTypeOf('function');
  });

  it('reports an invalid root component instead of silently serving an empty shell', async () => {
    const registry = pageRegistry(vi.fn());
    await expect(pageLinker(registry).link([PAGE_ID], PAGE_REF)).rejects.toMatchObject({
      appErrorType: 'SSR_TILE_LINK_FAILED',
      details: { reference: PAGE_ID },
    });
  });

  it('computes SSR closure IDs, resolves tile host bases, and memoizes descriptor loading', async () => {
    const view = {
      doc: {
        id: 'p1',
        ssr: true,
        reference: '@acme/app@1.0.0/main/component',
        children: [{ id: 'c1', reference: '@acme/ui@1.0.0/btn/component', children: [] }],
      } as IBlueprint,
      graph: {
        '@acme/app@1.0.0/main/component': ['@acme/ui@1.0.0/btn/component', 'deps/react@19.0.0', 'deps/@acme/ui@1.0.0/styles.css'],
        '@acme/ui@1.0.0/btn/component': ['deps/lodash@4.17.21'],
      },
    };

    const ids = linkIdsOf(view as never);
    expect(ids).toContain('@acme/app@1.0.0/main/component');
    expect(ids).toContain('@acme/ui@1.0.0/btn/component');
    expect(ids).toContain('deps/lodash@4.17.21');
    expect(ids).not.toContain('deps/react@19.0.0');
    expect(ids).not.toContain('deps/@acme/ui@1.0.0/styles.css');

    const providers = [
      { key: 'primary', publicBase: 'https://primary.test' },
      { key: 'kit', publicBase: 'https://kit.test/v1' },
      { key: 'kit', publicBase: 'https://ignored-dup.test' },
    ];
    const catalog = {
      '@acme/app@1.0.0/main/component': { id: '@acme/app@1.0.0/main/component', dependencies: [] },
      '@acme/ui@1.0.0/btn/component': { id: '@acme/ui@1.0.0/btn/component', provider: 'kit', dependencies: [] },
    };
    const bases = tileHostBasesOf(providers, catalog);
    expect(bases.tileHostBases).toEqual({ kit: 'https://kit.test/v1/' });
    expect(bases.baseOf('@acme/app@1.0.0/main/component')).toBe('https://primary.test/');
    expect(bases.baseOf('@acme/ui@1.0.0/btn/component')).toBe('https://kit.test/v1/');
    expect(bases.baseOf('unknown')).toBeUndefined();
    expect(bases.baseOfNamespace('@acme/ui')).toBe('https://kit.test/v1/');
    expect(bases.baseOfNamespace('missing')).toBeUndefined();

    const loadDescriptors = createTileDescriptorLoader();
    const env = {
      PROVIDERS: [
        {
          publicBase: 'https://primary.test',
          modules: [{ id: '@acme/app@1.0.0/main/component', dependencies: [] }],
        },
      ],
    };
    const d1 = await loadDescriptors(env);
    const d2 = await loadDescriptors(env);
    expect(d2).toBe(d1);
    expect(d1.catalog['@acme/app@1.0.0/main/component']).toBeDefined();
    expect(await loadDescriptors(undefined)).toBe(await loadDescriptors(undefined));
  });

  it('resolves held modules by canonical ID or shorthand blueprint ref and links closures safely', async () => {
    const mod: IHeldModule = { reference: '@acme/app@1.0.0/main/component', module: { Component: () => null } };
    const held = new Map<string, IHeldModule>([['@acme/app@1.0.0/main/component', mod]]);
    expect(heldModuleOf(held, null)).toBeUndefined();
    expect(heldModuleOf(held, '@acme/app@1.0.0/main/component')).toBe(mod);
    expect(heldModuleOf(held, '@acme/app@1.0.0/main')).toBe(mod);
    expect(heldModuleOf(held, 'nonexistent')).toBeUndefined();

    const binding: ISsrBinding = {
      substitutions: {
        'deps/react@19.0.0': { createElement: () => null },
        'react-dom': { render: () => null },
      },
      renderShell: () => Promise.resolve(new ReadableStream()),
    };

    // Queue recovers after a failing module import so subsequent link calls still work
    const linker = new ClosureLinker({ binding, base: 'https://cdn.test/', versions: undefined });
    await expect(linker.link(['nonexistent-module-for-test'], '@acme/app@1.0.0/main/component')).rejects.toThrow();
    const result = await linker.link([], '@acme/app@1.0.0/main/component');
    expect(result.app).toBeNull();
    expect(result.holder.getModule('@acme/app@1.0.0/main/component')).toBeUndefined();
  });
});

describe('ssr/previewLoader', () => {
  it('validates preview tokens, handles 404, reads page/prefab drafts, enriches articles, and attaches editor bridge', async () => {
    const contentStore = new Map<string, Response | (() => Response)>([
      [MANIFEST_PATH, () => new Response(JSON.stringify({
        version: 1,
        revision: 1,
        generation: 'gen1',
        config: { languages: ['en', 'ru'], namespace: 'site' },
        icon: null,
        routes: [
          { pattern: '/blog/post-1', name: 'post1', rev: 1, blob: 'pages/post1/versions/1.json' },
        ],
        gone: [],
        prefabs: {},
        roots: { version: 1, pages: {}, prefabs: {} },
      }), { status: 200 })],
      ['pages/home/drafts/draft01.json', () => new Response(JSON.stringify({
        id: 'home',
        reference: '@acme/app@1.0.0/main/component',
        pattern: '/',
        children: [],
      }), { status: 200 })],
      ['prefabs/card/versions/2.json', () => new Response(JSON.stringify({
        id: 'card',
        reference: '@acme/ui@1.0.0/card/component',
        children: [],
      }), { status: 200 })],
    ]);

    const content = {
      get: (key: string) => {
        const hit = contentStore.get(key);
        if (!hit) return Promise.resolve(new Response('missing', { status: 404 }));
        return Promise.resolve(typeof hit === 'function' ? hit() : hit);
      },
    } as unknown as ConnectorHandle;

    const bridgeId = '@mosetta/editor@1.0.0/bridge/component';
    const catalog = {
      [bridgeId]: { id: bridgeId, dependencies: [] },
    };

    // Missing token -> 400
    const badRes = await readPreviewDocument({
      request: new Request('https://site.test/'),
      env: undefined,
      content,
      catalog,
      base: 'https://cdn.test/',
      baseOfNamespace: () => undefined,
    });
    expect(badRes).toBeInstanceOf(Response);
    expect((badRes as Response).status).toBe(400);

    // Missing draft doc -> 404
    const notFoundRes = await readPreviewDocument({
      request: new Request('https://site.test/?previewToken=missing.draft01'),
      env: undefined,
      content,
      catalog,
      base: 'https://cdn.test/',
      baseOfNamespace: () => undefined,
    });
    expect(notFoundRes).toBeInstanceOf(Response);
    expect((notFoundRes as Response).status).toBe(404);

    // Valid draft page with editor bridge requested
    const loadedPage = await readPreviewDocument({
      request: new Request(`https://site.test/?previewToken=home.draft01&editorBridge=${encodeURIComponent(bridgeId)}`),
      env: undefined,
      content,
      catalog,
      base: 'https://cdn.test/',
      baseOfNamespace: () => undefined,
    });
    expect(loadedPage).not.toBeInstanceOf(Response);
    if (!(loadedPage instanceof Response)) {
      expect(loadedPage.doc.reference).toBe('@acme/app@1.0.0/main/component');
      expect(loadedPage.languages.defaultLanguage).toBe('en');
    }

    // Valid prefab revision preview
    const loadedPrefab = await readPreviewDocument({
      request: new Request('https://site.test/?previewToken=prefab.card.r2'),
      env: undefined,
      content,
      catalog: {},
      base: 'https://cdn.test/',
      baseOfNamespace: () => undefined,
    });
    expect(loadedPrefab).not.toBeInstanceOf(Response);
  });

  it('renders preview documents with SSR, without link, and degrades to shell on link failure', async () => {
    const renderedEnvelopes: Array<{ ssrRendered: boolean; hasApp: boolean }> = [];
    const binding: ISsrBinding = {
      substitutions: {},
      renderShell: (req) => {
        renderedEnvelopes.push({ ssrRendered: req.envelope.ssrRendered, hasApp: req.app !== null });
        return Promise.resolve(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('<!doctype html><html></html>'));
            controller.close();
          },
        }));
      },
    };
    const rootRef = '@acme/app@1.0.0/main/component';
    const view = {
      doc: { id: 'p1', ssr: true, reference: rootRef, children: [], meta: { title: 'Demo' } } as IBlueprint,
      graph: { [rootRef]: [] },
      catalog: { [rootRef]: { id: rootRef, dependencies: [] } },
      entries: [],
    };
    const route = { pattern: '/', path: '/', params: {}, query: {}, search: {}, lang: 'en' };
    const languages = { languages: ['en'], defaultLanguage: 'en', scheme: 'prefix' as const };

    // link = null -> shell with ssrRendered: false
    const resShell = await renderPreviewDocument({
      binding,
      request: new Request('https://site.test/'),
      env: undefined,
      base: 'https://cdn.test/',
      tileHostBases: {},
      view,
      route,
      languages,
      origin: 'https://site.test',
      link: null,
    });
    expect(resShell.status).toBe(200);
    expect(renderedEnvelopes.at(-1)).toEqual({ ssrRendered: false, hasApp: false });

    // link succeeds with app -> ssrRendered: true
    const resSsr = await renderPreviewDocument({
      binding,
      request: new Request('https://site.test/'),
      env: undefined,
      base: 'https://cdn.test/',
      tileHostBases: {},
      view,
      route,
      languages,
      link: () => Promise.resolve({ app: { Component: () => null }, holder: { getModule: vi.fn() } }),
    });
    expect(resSsr.status).toBe(200);
    expect(renderedEnvelopes.at(-1)).toEqual({ ssrRendered: true, hasApp: true });

    // link throws -> logs error and degrades to shell
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const resDegraded = await renderPreviewDocument({
      binding,
      request: new Request('https://site.test/'),
      env: undefined,
      base: 'https://cdn.test/',
      tileHostBases: {},
      view,
      route,
      languages,
      link: () => Promise.reject(new Error('ssr link crash')),
    });
    expect(resDegraded.status).toBe(200);
    expect(renderedEnvelopes.at(-1)).toEqual({ ssrRendered: false, hasApp: false });
    expect(errSpy).toHaveBeenCalled();
  });
});

describe('factory/gateTelemetry', () => {
  it('appends telemetry script to streamed and empty responses', async () => {
    const cfg = { ingestUrl: 'https://tel.test', traceId: 't1', siteId: 's1', projectId: 'p1', sampling: 1 };

    const streamed = appendTelemetryScript(
      new Response('<html><body>ok</body></html>', { status: 200, headers: { 'content-type': 'text/html', 'content-length': '28' } }),
      cfg as never,
    );
    expect(streamed.headers.has('content-length')).toBe(false);
    const html = await streamed.text();
    expect(html).toContain('<html><body>ok</body></html>');
    expect(html).toContain('<script id="mosettaTelemetry" type="application/json">');
    expect(html).toContain('"traceId":"t1"');

    const empty = appendTelemetryScript(new Response(null, { status: 200 }), cfg as never);
    expect(await empty.text()).toContain('<script id="mosettaTelemetry"');
  });

  it('tags isolate events with the request scope attrs, which win over isolate values', () => {
    const trace = new RequestTrace({ projectId: 'p1', traceId: 'tr-9' });
    const emitted: ITelemetryEvent[][] = [];
    const grant = createTelemetryGrant({
      trace, emitEvents: (events) => emitted.push([...events]),
    })!({ brand: '@a/b', name: 'tile', version: '1.0.0', side: 'server' });
    void grant.emit([{ name: 'step.one', projectId: 'other', traceId: 'spoof', attrs: { experiments: 'forged', own: 1 } }]);
    trace.enrich({ attrs: { experiments: '{"x":"A"}', experimentsPreview: true } });
    void grant.emit([{ name: 'step.two', attrs: { experiments: 'forged' } }]);
    expect(emitted.map((events) => events.map(({ name, projectId, traceId, attrs }) => ({ name, projectId, traceId, attrs })))).toEqual([
      [{ name: 'step.one', projectId: 'p1', traceId: 'tr-9', attrs: { experiments: 'forged', own: 1 } }],
      [{ name: 'step.two', projectId: 'p1', traceId: 'tr-9', attrs: { experiments: '{"x":"A"}', experimentsPreview: true } }],
    ]);
  });

  it('records action, SSR, degraded SSR, and client telemetry injection via applyGateTelemetry', async () => {
    const req = new Request('https://site.test/');
    const plain = new Response('ok');
    expect(await applyGateTelemetry(req, plain, undefined)).toBe(plain);

    const makeTelemetry = (clientConfigFor?: IFactoryTelemetry['clientConfigFor']) => {
      const trace = new RequestTrace({ traceId: 'tr-1', service: 'gate', operation: 'GET /' });
      const enrichSpy = vi.spyOn(trace, 'enrich');
      const stepSpy = vi.spyOn(trace, 'step');
      return { telemetry: { trace, clientConfigFor } as IFactoryTelemetry, enrichSpy, stepSpy };
    };

    // Action route (500 -> error level, 400 -> warn level)
    const tAction = makeTelemetry();
    await applyGateTelemetry(
      new Request(`https://site.test${ACTION_ROUTE_PREFIX}pkg/fn`),
      new Response('err', { status: 500 }),
      tAction.telemetry,
    );
    expect(tAction.stepSpy).toHaveBeenCalledWith('action.call', 'action', expect.objectContaining({ statusCode: 500, level: 'error' }));

    // Non-HTML response stamps x-mosetta-trace-id without altering the body
    const tJson = makeTelemetry();
    const jsonRes = new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    const jsonOut = await applyGateTelemetry(req, jsonRes, tJson.telemetry);
    expect(jsonOut.status).toBe(200);
    expect(jsonOut.headers.get('x-mosetta-trace-id')).toBe('tr-1');
    expect(await jsonOut.text()).toBe('{}');

    // HTML 200 with matched route/page & clientConfigFor -> injects script
    const tHtml = makeTelemetry(() => Promise.resolve({ ingestUrl: 'https://tel.test', traceId: 'tr-1' } as never));
    const htmlRes = new Response('<p>hi</p>', {
      status: 200,
      headers: {
        'content-type': 'text/html',
        [MATCHED_ROUTE_HEADER]: '/home',
        [MATCHED_PAGE_HEADER]: 'home',
      },
    });
    const out = await applyGateTelemetry(req, htmlRes, tHtml.telemetry);
    expect(tHtml.enrichSpy).toHaveBeenCalledWith({ route: '/home', pageId: 'home' });
    expect(tHtml.stepSpy).toHaveBeenCalledWith('route.matched', 'route', { statusCode: 200 });
    expect(tHtml.stepSpy).toHaveBeenCalledWith('ssr.render', 'ssr', { statusCode: 200, level: 'info' });
    expect(await out.text()).toContain('mosettaTelemetry');

    // Degraded HTML 200 with failing clientConfigFor -> records ssr.degraded and falls back to rawAnswer
    const tDeg = makeTelemetry(() => Promise.reject(new Error('config err')));
    const degRes = new Response('<p>shell</p>', {
      status: 200,
      headers: { 'content-type': 'text/html', [DEGRADED_HEADER]: '1' },
    });
    const degOut = await applyGateTelemetry(req, degRes, tDeg.telemetry);
    expect(degOut.status).toBe(200);
    expect(degOut.headers.get('x-mosetta-trace-id')).toBe('tr-1');
    expect(await degOut.text()).toBe('<p>shell</p>');
    expect(tDeg.stepSpy).toHaveBeenCalledWith('ssr.degraded', 'ssr', { statusCode: 200, level: 'warn' });
  });

  it('serves site favicons, data SVG fallbacks, https redirects, and 404; handles serviceHandOver', async () => {
    const knowledge = {
      siteIconPictureFor: vi.fn().mockResolvedValue({ body: new Uint8Array([1, 2]), type: 'image/png' }),
    };

    const ownGet = await serveFavicon(new Request('https://site.test/favicon.ico?i=abcdef012345'), {
      knowledge: knowledge as never,
      manager: {} as never,
      selector: 's1',
      own: { tag: 'abcdef012345', type: 'image/png' },
    });
    expect(ownGet.status).toBe(200);
    expect(ownGet.headers.get('cache-control')).toContain('immutable');
    expect(ownGet.headers.get('x-content-type-options')).toBe('nosniff');

    const ownHead = await serveFavicon(new Request('https://site.test/favicon.ico', { method: 'HEAD' }), {
      knowledge: knowledge as never,
      manager: {} as never,
      selector: 's1',
      own: { tag: 'abc123', key: 'icons/abc123.json', type: 'image/png' } as never,
    });
    expect(ownHead.status).toBe(200);
    expect(ownHead.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(ownHead.body).toBeNull();

    const svgReq = new Request('https://site.test/favicon.ico', {
      headers: { [SITE_ICON_HEADER]: 'data:image/svg+xml,%3Csvg%3E%3C/svg%3E' },
    });
    const svgRes = await serveFavicon(svgReq, { knowledge: knowledge as never, manager: {} as never, selector: 's1', own: null });
    expect(svgRes.status).toBe(200);
    expect(await svgRes.text()).toBe('<svg></svg>');

    const redirectReq = new Request('https://site.test/favicon.ico', {
      headers: { [SITE_ICON_HEADER]: 'https://cdn.test/icon.png' },
    });
    const redirectRes = await serveFavicon(redirectReq, { knowledge: knowledge as never, manager: {} as never, selector: 's1', own: null });
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.get('location')).toBe('https://cdn.test/icon.png');

    const missingRes = await serveFavicon(new Request('https://site.test/favicon.ico'), {
      knowledge: knowledge as never,
      manager: {} as never,
      selector: 's1',
      own: null,
    });
    expect(missingRes.status).toBe(404);

    // serviceHandOver
    const noBlock = serviceHandOver(null);
    expect(noBlock.status).toBe(204);
    expect(noBlock.headers.get(SERVICE_CALL_HEADER)).toBe('1');
    expect(noBlock.headers.has(BLOCK_HEADER)).toBe(false);

    const smallBlock = serviceHandOver({ id: 'b1', reference: '@a/b@1.0.0/c/component', settings: { ok: true } } as never);
    expect(smallBlock.headers.get(BLOCK_HEADER)).toBeTruthy();

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const hugeBlock = serviceHandOver({
      id: 'b2',
      reference: '@a/b@1.0.0/c/component',
      settings: { big: 'x'.repeat(BLOCK_WORD_MAX + 100) },
    } as never);
    expect(hugeBlock.headers.has(BLOCK_HEADER)).toBe(false);
    expect(warnSpy).toHaveBeenCalled();
  });
});

describe('factory/gateAnswer (runAndCacheAnswer)', () => {
  function makeCache(): IResponseCache & { entries: Map<string, Response> } {
    const entries = new Map<string, Response>();
    return {
      entries,
      match(req) {
        const key = typeof req === 'string' ? req : req.url;
        return Promise.resolve(entries.get(key)?.clone());
      },
      put(req, res) {
        const key = typeof req === 'string' ? req : req.url;
        entries.set(key, res.clone());
        return Promise.resolve();
      },
    };
  }

  function makeContext(overrides: {
    request?: Request;
    cache?: IResponseCache | null;
    iso?: Partial<ILineInstruction>;
    line?: Partial<ILineChosen>;
    runLearning?: ReturnType<typeof vi.fn>;
  } = {}) {
    const cache = overrides.cache === undefined ? makeCache() : overrides.cache;
    const runLearning = overrides.runLearning ?? vi.fn().mockResolvedValue(
      new Response('<html>ok</html>', {
        status: 200,
        headers: { 'content-type': 'text/html', 'cache-control': 'public, max-age=120' },
      }),
    );
    const deps = {
      scope: 'test',
      mosaicCache: cache,
      knowledge: {
        rootsFor: vi.fn().mockResolvedValue(null),
        catalogFor: vi.fn().mockResolvedValue({}),
      },
      lines: { runLearning },
      blocks: {},
      engines: new LruCache<string, string>(10),
    } as unknown as IGateDeps;

    const iso: ILineInstruction = {
      cacheId: 'site:demo:live',
      entry: 'site.js',
      modules: {},
      data: { SITE: true },
      ...overrides.iso,
    } as ILineInstruction;

    const site = {
      selector: 'demo',
      registry: [],
      manager: {},
      resolver: {},
      override: null,
      tab: null,
      epoch: 'ep1',
      generation: 'gen1',
      manifest: null,
    } as unknown as ISiteAsked;

    const line: ILineChosen = {
      iso,
      url: new URL('https://demo.mosetta.dev/hello'),
      preview: false,
      address: 'demo.mosetta.dev',
      disabled: [],
      vouched: 'gen1',
      block: null,
      endpointWord: null,
      ...overrides.line,
    };

    const pendingWork: Promise<unknown>[] = [];
    const waitUntil = (p: Promise<unknown>) => {
      pendingWork.push(p);
    };
    const trace = new RequestTrace({ traceId: 'trace-gate', service: 'gate', operation: 'GET /hello' });
    const grants = {} as IGrants;
    const request = overrides.request ?? new Request('https://demo.mosetta.dev/hello');

    return {
      deps,
      ctx: {
        request,
        site,
        line,
        grants,
        timing: new ServerTiming(),
        waitUntil,
        telemetry: { trace },
      },
      cache,
      runLearning,
      pendingWork,
      trace,
    };
  }

  it('caches fresh 200 responses, serves subsequent edge cache hits, and forwards sanitized replay headers', async () => {
    const cache = makeCache();
    let capturedReplayReq: Request | null = null;
    const runLearning = vi.fn().mockImplementation((opts: { replay: (f: Record<string, unknown>) => Request }) => {
      capturedReplayReq = opts.replay({ recomposed: true });
      return Promise.resolve(new Response('<html>cached-body</html>', {
        status: 200,
        headers: { 'content-type': 'text/html', 'cache-control': 'public, s-maxage=90' },
      }));
    });

    const first = makeContext({
      cache,
      runLearning,
      request: new Request('https://demo.mosetta.dev/hello', {
        headers: { [SITE_HEADER]: 'spoof', [PROJECT_ACCESS_HEADER]: 'spoof', [SITE_ICON_HEADER]: 'icon-v1' },
      }),
      line: {
        endpointWord: 'ep-word',
        block: { id: 'b1', reference: '@a/b@1.0.0/c/component', settings: {} } as never,
      },
    });

    const res1 = await runAndCacheAnswer(first.deps, first.ctx);
    expect(res1.status).toBe(200);
    await Promise.all(first.pendingWork);
    expect(cache.entries.size).toBe(1);

    // Replay sanitized sensitive headers on site isolate and added protocol headers
    expect(capturedReplayReq!.headers.has(SITE_HEADER)).toBe(false);
    expect(capturedReplayReq!.headers.has(PROJECT_ACCESS_HEADER)).toBe(false);
    expect(capturedReplayReq!.headers.get(TRACE_ID_HEADER)).toBe('trace-gate');
    expect(capturedReplayReq!.headers.get(ENDPOINT_HEADER)).toBe('ep-word');
    expect(capturedReplayReq!.headers.get(BLOCK_HEADER)).toBeTruthy();

    // Second request hits edge cache without calling runLearning
    const second = makeContext({
      cache,
      runLearning: vi.fn(),
      request: new Request('https://demo.mosetta.dev/hello', {
        headers: { [SITE_ICON_HEADER]: 'icon-v1' },
      }),
    });
    const stepSpy = vi.spyOn(second.trace, 'step');
    const res2 = await runAndCacheAnswer(second.deps, second.ctx);
    expect(await res2.text()).toBe('<html>cached-body</html>');
    expect(second.runLearning).not.toHaveBeenCalled();
    expect(stepSpy).toHaveBeenCalledWith('cache.hit', 'edge', { statusCode: 200 });
  });

  it('skips caching for private/no-store/set-cookie/vary/authenticated responses and handles bad engine hand-over', async () => {
    const cache = makeCache();
    const runLearning = vi.fn().mockResolvedValue(
      new Response('private', { status: 200, headers: { 'cache-control': 'private, max-age=60' } }),
    );
    const priv = makeContext({ cache, runLearning });
    await runAndCacheAnswer(priv.deps, priv.ctx);
    await Promise.all(priv.pendingWork);
    expect(cache.entries.size).toBe(0);

    // Private page bypasses shared cache completely and returns private, no-store
    const privLine = makeContext({
      cache,
      line: { isPrivate: true },
      request: new Request('https://demo.mosetta.dev/account', {
        headers: { authorization: 'Bearer tok', [IDENTITY_HEADER]: 'user', cookie: 'session=alice', 'x-custom': 'yes' },
      }),
    });
    const privRes = await runAndCacheAnswer(privLine.deps, privLine.ctx);
    await Promise.all(privLine.pendingWork);
    expect(privRes.headers.get('cache-control')).toBe('private, no-store');
    expect(cache.entries.size).toBe(0);

    // Public page strips cookies/auth/custom headers before SSR and shares edge cache
    const pubCache = makeCache();
    const pubWithAuth = makeContext({
      cache: pubCache,
      request: new Request('https://demo.mosetta.dev/hello', {
        headers: { authorization: 'Bearer tok', [IDENTITY_HEADER]: 'user', cookie: '_ga=1; _fbp=2', 'x-custom': 'yes' },
      }),
    });
    const pubRes = await runAndCacheAnswer(pubWithAuth.deps, pubWithAuth.ctx);
    await Promise.all(pubWithAuth.pendingWork);
    expect(pubRes.headers.get('cache-control')).toBe('private, no-cache');
    expect(pubRes.headers.get('etag')).toMatch(/^W\/"[a-f0-9]{24}"$/);
    expect(pubCache.entries.size).toBe(1);

    // Invalid engine hand-over header returns 502
    const badHandOver = makeContext({
      cache,
      runLearning: vi.fn().mockResolvedValue(
        new Response('switch', { status: 200, headers: { [SITE_ENGINE_HEADER]: 'invalid engine id!' } }),
      ),
    });
    const badRes = await runAndCacheAnswer(badHandOver.deps, badHandOver.ctx);
    expect(badRes.status).toBe(502);
    expect(await badRes.text()).toContain('bad engine hand-over');

    // Cached handOverRecord with bad engine ID also triggers switchToEngine -> 502
    const cacheWithHandover = makeCache();
    const probe = makeContext({ cache: cacheWithHandover });
    const cacheUrl = new URL('https://demo.mosetta.dev/hello');
    cacheUrl.searchParams.set(CACHE_KEY_PARAM, 'site:demo:live@ep1@gen1@http2');
    cacheWithHandover.entries.set(cacheUrl.toString(), handOverRecord('bad engine!'));
    const cachedBad = await runAndCacheAnswer(probe.deps, probe.ctx);
    expect(cachedBad.status).toBe(502);
  });
});

describe('devContent and devContentManifest', () => {
  it('validates devPathOf against traversal, control chars, backslashes, and invalid encoding', () => {
    expect(devPathOf(new URL('https://dev.test/__mosetta__/content/pages/home/page.json')))
      .toBe('/__mosetta__/content/pages/home/page.json');
    expect(devPathOf(new URL('https://dev.test/__mosetta__/content/pages/a%2f..%2fsecret'))).toBeNull();
    expect(devPathOf(new URL('https://dev.test/__mosetta__/content/pages/a%2f.%2fb'))).toBeNull();
    expect(devPathOf(new URL('https://dev.test/__mosetta__/content/pages/a%5Cb'))).toBeNull();
    expect(devPathOf(new URL('https://dev.test/__mosetta__/content/pages/a%00b'))).toBeNull();
    expect(devPathOf(new URL('https://dev.test/__mosetta__/content/%E0%A4%A'))).toBeNull();
  });

  it('synthesizes route variants from local and attached catalogs, including project prefabs', async () => {
    const meta = { live: 1, versions: { 1: 'published' } };
    const local = { reference: 'demo@1.2.3/choose', settings: { flag: 'demo:split' } };
    const external = { reference: '@acme/geo-kit@1.0.0/choice', settings: { key: '@acme/geo-kit:region' } };
    const env: IContentEnv = {
      APP: createMemoryFetcher({ 'config.json': { namespace: 'site' } }),
      PAGES: createMemoryFetcher({
        'home/page.json': meta,
        'home/versions/1.json': { pattern: '/', children: [local, { reference: 'site@live/card/prefab' }] },
        'info/page.json': meta,
        'info/versions/1.json': { pattern: '/info', children: [{ ...local, settings: { other: 'demo:split' } }] },
      }),
      PREFABS: createMemoryFetcher({
        'card/prefab.json': meta,
        'card/versions/1.json': { root: { children: [external] } },
      }),
      FILES: createMemoryFetcher({
        'current/public/demo@1.2.3/manifest.json': {
          version: 1, pkg: 'demo', release: '1.2.3',
          entities: [{ id: local.reference + '/component', variantSlotSwitch: { settingKey: 'flag' } }],
        },
      }),
      DEV_PALETTES: { descriptors: () => Promise.resolve([{
        id: external.reference + '/component', variantSlotSwitch: { settingKey: 'key' },
        reference: { namespace: '@acme/geo-kit', version: '1.0.0', name: 'choice', type: 'component' },
      }]) },
    };
    const result = await contentObject(new Request('https://dev.test/m'), MANIFEST_PATH, env);
    const manifest = await result.json() as { routes: { variants?: string[] }[]; roots: unknown };
    expect(manifest.routes[0].variants).toEqual(['@acme/geo-kit:region', 'demo:split']);
    expect(manifest.routes[1]).not.toHaveProperty('variants');
    expect(JSON.stringify(manifest.roots)).not.toContain('variant');
  });

  it('serves manifest, published keys, published immutable docs, derived roots, config, and CRUD with policy checks', async () => {
    const pages = createMemoryFetcher({
      'home/page.json': { live: 1, versions: { 1: 'published', 2: 'draft' } },
      'home/versions/1.json': { id: 'home', pattern: '/', reference: '@acme/app@1.0.0/main/component', children: [] },
      'home/drafts/draft01.json': { id: 'home', seq: 1, reference: '@acme/app@1.0.0/main/component' },
    });
    const prefabs = createMemoryFetcher({
      'card/prefab.json': { live: 1, versions: { 1: 'published' } },
      'card/versions/1.json': { id: 'card', reference: '@acme/ui@1.0.0/card/component', children: [] },
    });
    const app = createMemoryFetcher({
      'config.json': { languages: ['en', 'ru'], namespace: 'site' },
    });
    const env: IContentEnv = { PAGES: pages, PREFABS: prefabs, APP: app };

    // Null path -> 400; unrelated path -> null
    expect((await handleContent(new Request('https://dev.test/x'), new URL('https://dev.test/x'), env, null))?.status).toBe(400);
    expect(await handleContent(new Request('https://dev.test/other'), new URL('https://dev.test/other'), env)).toBeNull();

    // Published keys list + 304 ETag
    const pubUrl = new URL(`https://dev.test/__mosetta__/${PUBLISHED_PREFIX}`);
    const pubRes = (await handleContent(new Request(pubUrl), pubUrl, env))!;
    expect(pubRes.status).toBe(200);
    const pubEtag = pubRes.headers.get('etag')!;
    const pub304 = (await handleContent(new Request(pubUrl, { headers: { 'if-none-match': pubEtag } }), pubUrl, env))!;
    expect(pub304.status).toBe(304);

    // Published immutable doc vs unpublished revision
    const docUrl = new URL('https://dev.test/__mosetta__/pages/home/1.json');
    const docRes = (await handleContent(new Request(docUrl), docUrl, env))!;
    expect(docRes.status).toBe(200);
    expect(docRes.headers.get('cache-control')).toContain('immutable');
    const unpubUrl = new URL('https://dev.test/__mosetta__/pages/home/2.json');
    expect((await handleContent(new Request(unpubUrl), unpubUrl, env))!.status).toBe(404);

    // Synthesized manifest + 304 + PUT/POST
    const manRes = await contentObject(new Request('https://dev.test/m'), MANIFEST_PATH, env);
    expect(manRes.status).toBe(200);
    const manEtag = manRes.headers.get('etag')!;
    const manJson = await manRes.json() as { routes: unknown[]; prefabs: Record<string, unknown> };
    expect(manJson.routes).toHaveLength(1);
    expect(manJson.prefabs.card).toBeDefined();
    expect((await contentObject(new Request('https://dev.test/m', { headers: { 'if-none-match': manEtag } }), MANIFEST_PATH, env)).status).toBe(304);
    expect((await contentObject(new Request('https://dev.test/m', { method: 'PUT' }), MANIFEST_PATH, env)).status).toBe(200);
    expect((await contentObject(new Request('https://dev.test/m', { method: 'POST' }), MANIFEST_PATH, env)).status).toBe(405);

    // config.json & derived paths (roots, published, gone)
    expect((await contentObject(new Request('https://dev.test/c'), 'config.json', env)).status).toBe(200);
    expect((await contentObject(new Request('https://dev.test/c', { method: 'PUT' }), 'config.json', env)).status).toBe(405);
    expect((await contentObject(new Request('https://dev.test/r'), ROOTS_PATH, env)).status).toBe(200);
    expect((await contentObject(new Request('https://dev.test/r', { method: 'PUT' }), ROOTS_PATH, env)).status).toBe(200);
    expect((await contentObject(new Request('https://dev.test/p'), `${PUBLISHED_PREFIX}home`, env)).status).toBe(404);
    expect((await contentObject(new Request('https://dev.test/p', { method: 'PUT' }), `${PUBLISHED_PREFIX}home`, env)).status).toBe(200);
    expect((await contentObject(new Request('https://dev.test/g'), `${GONE_PREFIX}old`, env)).status).toBe(404);
    expect((await contentObject(new Request('https://dev.test/g', { method: 'DELETE' }), `${GONE_PREFIX}old`, env)).status).toBe(200);

    // Collection GET: list, draftList, object, 404
    const listRes = await contentObject(new Request('https://dev.test/l'), 'pages/', env);
    expect(await listRes.json()).toEqual(['home']);
    const draftListRes = await contentObject(new Request('https://dev.test/dl'), 'pages/home/drafts/', env);
    expect(await draftListRes.json()).toEqual(['draft01']);
    expect((await contentObject(new Request('https://dev.test/o'), 'pages/home/versions/1.json', env)).status).toBe(200);
    expect((await contentObject(new Request('https://dev.test/o'), 'pages/home/versions/99.json', env)).status).toBe(404);

    // PUT validation: bad JSON, immutable version 409, missing meta for draft 404, stale draft 412, valid draft PUT
    expect((await contentObject(new Request('https://dev.test/w', { method: 'PUT', body: '{bad' }), 'pages/home/versions/2.json', env)).status).toBe(400);
    expect((await contentObject(new Request('https://dev.test/w', { method: 'PUT', body: '{}' }), 'pages/home/versions/1.json', env)).status).toBe(409);
    expect((await contentObject(new Request('https://dev.test/w', { method: 'PUT', body: '{}' }), 'pages/ghost/drafts/draft01.json', env)).status).toBe(404);
    expect((await contentObject(new Request('https://dev.test/w', { method: 'PUT', body: JSON.stringify({ id: 'home', seq: 5 }) }), 'pages/home/drafts/draft01.json', env)).status).toBe(412);
    expect((await contentObject(new Request('https://dev.test/w', { method: 'PUT', body: JSON.stringify({ id: 'home', seq: 1 }) }), 'pages/home/drafts/draft02.json', env)).status).toBe(200);

    // DELETE validation: version 409, non-deletable 400, draft 200
    expect((await contentObject(new Request('https://dev.test/d', { method: 'DELETE' }), 'pages/home/versions/1.json', env)).status).toBe(409);
    expect((await contentObject(new Request('https://dev.test/d', { method: 'DELETE' }), 'pages/home/page.json', env)).status).toBe(400);
    expect((await contentObject(new Request('https://dev.test/d', { method: 'DELETE' }), 'pages/home/drafts/draft02.json', env)).status).toBe(200);

    // Bad path / missing binding / 405
    expect((await contentObject(new Request('https://dev.test/x'), 'invalid/path', env)).status).toBe(400);
    expect((await contentObject(new Request('https://dev.test/x'), 'pages/', {})).status).toBe(501);
    expect((await contentObject(new Request('https://dev.test/x', { method: 'POST' }), 'pages/', env)).status).toBe(405);

    // Managed icon paths
    const managedEnv: IContentEnv = {
      ...env,
      managedRead: (_req, key) => Promise.resolve(new Response(JSON.stringify({ managed: key }), { status: 200, headers: { etag: '"m1"' } })),
    };
    expect((await contentObject(new Request('https://dev.test/i'), 'icon.json', managedEnv)).status).toBe(200);
    expect((await contentObject(new Request('https://dev.test/i', { method: 'PUT' }), 'icon.json', managedEnv)).status).toBe(403);
    expect((await contentObject(new Request('https://dev.test/o'), 'pages/home/page.json', managedEnv)).status).toBe(200);

    // listContentKeys
    const keys = await listContentKeys(env, '');
    expect(keys.map((k) => k.Key)).toContain(MANIFEST_PATH);
    expect(keys.map((k) => k.Key)).toContain('config.json');
    expect(keys.map((k) => k.Key)).toContain('pages/home/page.json');
  });
});
