import { describe, expect, it, vi } from 'vitest';
import type { ISiteManifest } from '@mosetta/content/manifest';
import type { ILineInstruction } from '@mosetta/router/core';
import { IDENTITY_HEADER } from '@mosetta/server-action/core';
import { RequestTrace } from '@mosetta/telemetry-core';
import { isPrivateSiteRoute, etagMatches, sharedFreshness, siteLinePolicy } from '../src/factory/cachePolicy';
import { runAndCacheAnswer } from '../src/factory/gateAnswer';
import type { IGateDeps, ILineChosen, ISiteAsked } from '../src/factory/gateRouting';
import { PRIVATE_PAGE_HEADER } from '../src/factory/shared';
import type { IGrants } from '../src/factory/shared';
import { LruCache } from '../src/internal/lruCache';
import { ServerTiming } from '../src/serverTiming';
import type { IResponseCache } from '../src/types';

function makeConditionalCache(): IResponseCache & {
  entries: Map<string, Response>;
  matchCalls: number;
  conditionalCalls: number;
  putCalls: number;
} {
  const entries = new Map<string, Response>();
  const cache = {
    entries,
    matchCalls: 0,
    conditionalCalls: 0,
    putCalls: 0,
    match(req: Request) {
      cache.matchCalls += 1;
      return Promise.resolve(entries.get(req.url)?.clone());
    },
    matchConditional(req: Request, ifNoneMatch: string) {
      cache.conditionalCalls += 1;
      const stored = entries.get(req.url);
      if (!stored) return Promise.resolve(undefined);
      if (etagMatches(ifNoneMatch, stored.headers.get('etag'))) {
        const headers = new Headers();
        for (const h of ['etag', 'cache-control', 'x-mosetta-render-cache-control']) {
          const val = stored.headers.get(h);
          if (val !== null) headers.set(h, val);
        }
        return Promise.resolve(new Response(null, { status: 304, headers }));
      }
      return Promise.resolve(stored.clone());
    },
    put(req: Request, res: Response) {
      cache.putCalls += 1;
      entries.set(req.url, res.clone());
      return Promise.resolve();
    },
  };
  return cache;
}

function makeGateContext(options: {
  request: Request;
  cache: IResponseCache | null;
  generation?: string | null;
  epoch?: string;
  iso?: Partial<ILineInstruction>;
  line?: Partial<ILineChosen>;
  runLearning: ReturnType<typeof vi.fn>;
}) {
  const deps = {
    scope: 'test',
    mosaicCache: options.cache,
    knowledge: { keptCatalog: () => ({}) },
    lines: { runLearning: options.runLearning },
    blocks: {},
    engines: new LruCache<string, string>(10),
  } as unknown as IGateDeps;

  const iso: ILineInstruction = {
    cacheId: 'site:demo:live',
    modules: {},
    data: { SITE: true },
    ...options.iso,
  };
  const site = {
    selector: 'demo',
    registry: [],
    manager: {},
    resolver: {},
    override: null,
    tab: null,
    epoch: options.epoch ?? 'ep1',
    generation: options.generation ?? 'gen1',
    manifest: null,
  } as unknown as ISiteAsked;
  const line: ILineChosen = {
    iso,
    url: new URL(options.request.url),
    preview: false,
    isPrivate: false,
    address: 'demo.mosetta.dev',
    disabled: [],
    vouched: options.generation ?? 'gen1',
    block: null,
    endpointWord: null,
    ...options.line,
  };
  const pending: Promise<unknown>[] = [];
  return {
    deps,
    pending,
    ctx: {
      request: options.request,
      site,
      line,
      grants: {} as IGrants,
      timing: new ServerTiming(),
      waitUntil: (p: Promise<unknown>) => {
        pending.push(p);
      },
      telemetry: { trace: new RequestTrace({ traceId: 't-1', service: 'gate', operation: 'GET' }) },
    },
  };
}

describe('PM-0085 HTML caching, public SSR stripping, private tiles, and ETag/304', () => {
  it('public page strips _ga/_fbp cookies, auth, identity, and custom headers before SSR, hits cache, returns 304 on ETag, and invalidates on publish', async () => {
    const cache = makeConditionalCache();
    const seenHeaders: Array<{ cookie: string | null; auth: string | null; identity: string | null; custom: string | null }> = [];
    let renderCount = 0;

    const runLearning = vi.fn().mockImplementation((opts: { replay: (f: Record<string, unknown>) => Request }) => {
      renderCount += 1;
      const req = opts.replay({});
      seenHeaders.push({
        cookie: req.headers.get('cookie'),
        auth: req.headers.get('authorization'),
        identity: req.headers.get(IDENTITY_HEADER),
        custom: req.headers.get('x-custom-header'),
      });
      return Promise.resolve(new Response(`<html><body>v${renderCount}</body></html>`, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'x-mosetta-trace-id': `render-trace-${renderCount}` },
      }));
    });

    // 1) First visit with tracking cookies and custom headers -> SSR renders with all stripped
    const first = makeGateContext({
      cache,
      runLearning,
      request: new Request('https://demo.mosetta.dev/', {
        headers: {
          cookie: '_ga=GA1.2.123; _fbp=fb.1.456; session=userA',
          authorization: 'Bearer secret-token',
          [IDENTITY_HEADER]: '{"id":"alice"}',
          'x-custom-header': 'foo',
        },
      }),
    });
    const res1 = await runAndCacheAnswer(first.deps, first.ctx);
    await Promise.all(first.pending);

    expect(res1.status).toBe(200);
    expect(await res1.text()).toBe('<html><body>v1</body></html>');
    expect(res1.headers.get('cache-control')).toBe('private, no-cache');
    const etag1 = res1.headers.get('etag');
    expect(etag1).toMatch(/^W\/"[a-f0-9]{24}"$/);
    expect(seenHeaders).toEqual([{ cookie: null, auth: null, identity: null, custom: null }]);
    expect(renderCount).toBe(1);

    // 2) Second visit with DIFFERENT tracking cookies & custom header -> cache HIT (worker not called)
    const second = makeGateContext({
      cache,
      runLearning,
      request: new Request('https://demo.mosetta.dev/', {
        headers: {
          cookie: '_ga=GA1.2.999; cookie_consent=1',
          'x-custom-header': 'bar',
          'cache-control': 'max-age=0',
        },
      }),
    });
    const res2 = await runAndCacheAnswer(second.deps, second.ctx);
    expect(res2.status).toBe(200);
    expect(await res2.text()).toBe('<html><body>v1</body></html>');
    expect(res2.headers.get('etag')).toBe(etag1);
    expect(res2.headers.get('cache-control')).toBe('private, no-cache');
    expect(res2.headers.get('x-mosetta-trace-id')).toBeNull();
    expect(renderCount).toBe(1);

    // 3) Conditional repeat visit with If-None-Match -> 304 Not Modified (0 bytes, via matchConditional, worker not called)
    const third = makeGateContext({
      cache,
      runLearning,
      request: new Request('https://demo.mosetta.dev/', {
        headers: { 'if-none-match': etag1!, cookie: '_ga=GA1.2.777' },
      }),
    });
    const res3 = await runAndCacheAnswer(third.deps, third.ctx);
    expect(res3.status).toBe(304);
    expect(await res3.text()).toBe('');
    expect(res3.headers.get('etag')).toBe(etag1);
    expect(res3.headers.get('cache-control')).toBe('private, no-cache');
    expect(cache.conditionalCalls).toBe(1);
    expect(renderCount).toBe(1);

    // 4) Publish changes generation -> ETag changes -> immediate fresh 200 OK even with old If-None-Match
    const fourth = makeGateContext({
      cache,
      runLearning,
      generation: 'gen2',
      request: new Request('https://demo.mosetta.dev/', {
        headers: { 'if-none-match': etag1! },
      }),
    });
    const res4 = await runAndCacheAnswer(fourth.deps, fourth.ctx);
    await Promise.all(fourth.pending);
    expect(res4.status).toBe(200);
    expect(await res4.text()).toBe('<html><body>v2</body></html>');
    expect(res4.headers.get('etag')).not.toBe(etag1);
    expect(renderCount).toBe(2);
  });

  it('private page bypasses shared cache, forwards full app cookies/auth/identity/custom headers to SSR, and returns private, no-store', async () => {
    const cache = makeConditionalCache();
    const runLearning = vi.fn().mockImplementation((opts: { replay: (f: Record<string, unknown>) => Request }) => {
      const req = opts.replay({});
      const payload = JSON.stringify({
        cookie: req.headers.get('cookie'),
        auth: req.headers.get('authorization'),
        identity: req.headers.get(IDENTITY_HEADER),
        custom: req.headers.get('x-custom-header'),
      });
      return Promise.resolve(new Response(`<html>${payload}</html>`, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }));
    });

    const userA = makeGateContext({
      cache,
      runLearning,
      line: { isPrivate: true },
      request: new Request('https://demo.mosetta.dev/account', {
        headers: {
          cookie: 'session=alice; mosetta-session=host-secret',
          authorization: 'Bearer alice-jwt',
          [IDENTITY_HEADER]: '{"id":"alice"}',
          'x-custom-header': 'tenant-a',
        },
      }),
    });
    const resA = await runAndCacheAnswer(userA.deps, userA.ctx);
    await Promise.all(userA.pending);
    expect(resA.status).toBe(200);
    expect(resA.headers.get('cache-control')).toBe('private, no-store');
    expect(resA.headers.get('etag')).toBeNull();
    expect(await resA.text()).toBe(`<html>${JSON.stringify({
      cookie: 'session=alice',
      auth: 'Bearer alice-jwt',
      identity: '{"id":"alice"}',
      custom: 'tenant-a',
    })}</html>`);

    const userB = makeGateContext({
      cache,
      runLearning,
      line: { isPrivate: true },
      request: new Request('https://demo.mosetta.dev/account', {
        headers: {
          cookie: 'session=bob',
          authorization: 'Bearer bob-jwt',
          [IDENTITY_HEADER]: '{"id":"bob"}',
          'x-custom-header': 'tenant-b',
        },
      }),
    });
    const resB = await runAndCacheAnswer(userB.deps, userB.ctx);
    await Promise.all(userB.pending);
    expect(resB.headers.get('cache-control')).toBe('private, no-store');
    expect(await resB.text()).toContain('"cookie":"session=bob"');
    expect(await resB.text().catch(() => '')).toBe('');
    expect(cache.matchCalls).toBe(0);
    expect(cache.conditionalCalls).toBe(0);
    expect(cache.putCalls).toBe(0);
    expect(runLearning).toHaveBeenCalledTimes(2);
  });

  it('ServerAction POST from a cached public page still receives full cookies, Authorization, IDENTITY_HEADER, and custom headers', async () => {
    const cache = makeConditionalCache();
    let captured: Request | null = null;
    const runLearning = vi.fn().mockImplementation((opts: { replay: (f: Record<string, unknown>) => Request }) => {
      captured = opts.replay({});
      return Promise.resolve(Response.json({ ok: true }));
    });

    const actionCtx = makeGateContext({
      cache,
      runLearning,
      iso: { cacheId: 'sa:@acme/shop@1.0.0/cart/server', data: {} },
      line: { isPrivate: false },
      request: new Request('https://demo.mosetta.dev/api/server-action/@acme/shop@1.0.0/cart/server/add', {
        method: 'POST',
        headers: {
          cookie: 'cart=42; _ga=1',
          authorization: 'Bearer user-token',
          [IDENTITY_HEADER]: '{"id":"alice"}',
          'x-custom-header': 'action-val',
        },
        body: JSON.stringify({ sku: 'A1' }),
      }),
    });
    const res = await runAndCacheAnswer(actionCtx.deps, actionCtx.ctx);
    expect(res.status).toBe(200);
    expect(captured!.headers.get('cookie')).toBe('cart=42; _ga=1');
    expect(captured!.headers.get('authorization')).toBe('Bearer user-token');
    expect(captured!.headers.get(IDENTITY_HEADER)).toBe('{"id":"alice"}');
    expect(captured!.headers.get('x-custom-header')).toBe('action-val');
    expect(cache.putCalls).toBe(0);
  });

  it('classifies private routes from manifest flag, catalog tile flag, workbench path, preview, override, and host header', () => {
    const manifest: ISiteManifest = {
      version: 1,
      revision: 1,
      generation: 'g1',
      config: { languages: ['en', 'ru'] },
      icon: null,
      routes: [
        { pattern: '/', name: 'home', rev: 1, blob: 'pages/home/versions/1.json' },
        { pattern: '/account', name: 'account', rev: 1, blob: 'pages/account/versions/1.json', private: true },
        { pattern: '/profile', name: 'profile', rev: 1, blob: 'pages/profile/versions/1.json' },
      ],
      gone: [],
      prefabs: {},
      roots: {
        v: 1,
        pages: {
          home: { root: '@acme/site@1.0.0/root', refs: ['@acme/site@1.0.0/hero'] },
          account: { root: '@acme/site@1.0.0/root', refs: ['@acme/site@1.0.0/secret'], private: true },
          profile: { root: '@acme/site@1.0.0/root', refs: ['@acme/site@1.0.0/sessionBox'] },
        },
        prefabs: {},
      },
    };
    const catalog = {
      '@acme/site@1.0.0/root/component': { id: '@acme/site@1.0.0/root/component' },
      '@acme/site@1.0.0/hero/component': { id: '@acme/site@1.0.0/hero/component' },
      '@acme/site@1.0.0/sessionBox/component': { id: '@acme/site@1.0.0/sessionBox/component', private: true },
    };
    const base = {
      preview: false,
      hasOverride: false,
      hasViewKey: false,
      manifest,
      roots: manifest.roots,
      catalog,
    };

    expect(isPrivateSiteRoute({ ...base, request: new Request('https://demo.test/'), url: new URL('https://demo.test/') })).toBe(false);
    expect(isPrivateSiteRoute({ ...base, request: new Request('https://demo.test/ru/account'), url: new URL('https://demo.test/ru/account') })).toBe(true);
    expect(isPrivateSiteRoute({ ...base, request: new Request('https://demo.test/profile'), url: new URL('https://demo.test/profile') })).toBe(true);
    // PM-0135: no path hardcode for /workbench; privacy comes solely from private: true tiles/routes or preview/host headers.
    expect(isPrivateSiteRoute({ ...base, request: new Request('https://demo.test/workbench/pages'), url: new URL('https://demo.test/workbench/pages') })).toBe(false);
    expect(isPrivateSiteRoute({ ...base, preview: true, request: new Request('https://demo.test/'), url: new URL('https://demo.test/') })).toBe(true);
    expect(isPrivateSiteRoute({
      ...base,
      request: new Request('https://demo.test/', { headers: { [PRIVATE_PAGE_HEADER]: '1' } }),
      url: new URL('https://demo.test/'),
    })).toBe(true);
  });

  it('classifies SSR pages referencing private prefabs (direct, nested, or catalog-flagged) as private', () => {
    const manifest: ISiteManifest = {
      version: 1,
      revision: 2,
      generation: 'g2',
      config: { namespace: 'site' },
      icon: null,
      routes: [
        { pattern: '/about', name: 'about', rev: 1, blob: 'pages/about/versions/1.json' },
        { pattern: '/nested', name: 'nested', rev: 1, blob: 'pages/nested/versions/1.json' },
        { pattern: '/catalog-priv', name: 'catalogPriv', rev: 1, blob: 'pages/catalogPriv/versions/1.json' },
        { pattern: '/public', name: 'pub', rev: 1, blob: 'pages/pub/versions/1.json' },
        { pattern: '/cyclic', name: 'cyclic', rev: 1, blob: 'pages/cyclic/versions/1.json' },
      ],
      gone: [],
      prefabs: {},
      roots: {
        v: 1,
        pages: {
          about: { root: '@acme/site@1.0.0/root/component', refs: ['site/nav/prefab'] },
          nested: { root: '@acme/site@1.0.0/root/component', refs: [], prefabs: ['site@live/shell/prefab'] },
          catalogPriv: { root: '@acme/site@1.0.0/root/component', refs: [], prefabs: ['site@live/staleNav/prefab'] },
          pub: { root: '@acme/site@1.0.0/root/component', refs: [], prefabs: ['site@live/footer/prefab'] },
          cyclic: { root: '@acme/site@1.0.0/root/component', refs: [], prefabs: ['site@live/loopA/prefab'] },
        },
        prefabs: {
          nav: { refs: ['@acme/auth@1.0.0/user/component'], private: true },
          shell: { refs: [], prefabs: ['site@live/nav/prefab'] },
          staleNav: { refs: ['@acme/auth@1.0.0/user/component'] },
          footer: { refs: ['@acme/site@1.0.0/text/component'] },
          loopA: { refs: [], prefabs: ['site@live/loopB/prefab'] },
          loopB: { refs: [], prefabs: ['site@live/loopA/prefab'] },
        },
      },
    };
    const catalog = {
      '@acme/auth@1.0.0/user/component': { id: '@acme/auth@1.0.0/user/component', private: true },
      '@acme/site@1.0.0/text/component': { id: '@acme/site@1.0.0/text/component' },
    };
    const check = (path: string) => siteLinePolicy({
      request: new Request(`https://demo.test${path}`),
      url: new URL(`https://demo.test${path}`),
      preview: false,
      hasOverride: false,
      hasViewKey: false,
      manifest,
      roots: manifest.roots,
      catalog,
    });

    expect(check('/about')).toEqual({ isPrivate: true, variantIds: undefined });
    expect(check('/nested')).toEqual({ isPrivate: true, variantIds: undefined });
    expect(check('/catalog-priv')).toEqual({ isPrivate: true, variantIds: undefined });
    expect(check('/public')).toEqual({ isPrivate: false, variantIds: undefined });
    expect(check('/cyclic')).toEqual({ isPrivate: false, variantIds: undefined });
  });

  it('allows transport Vary: Accept-Encoding from edge runtimes while skipping non-encoding Vary headers', () => {
    expect(sharedFreshness(new Response('<html/>', { headers: { 'content-type': 'text/html' } }))).toBe(600);
    expect(sharedFreshness(new Response('<html/>', { headers: { 'content-type': 'text/html', vary: 'Accept-Encoding' } }))).toBe(600);
    expect(sharedFreshness(new Response('<html/>', { headers: { 'content-type': 'text/html', vary: ' accept-encoding ' } }))).toBe(600);
    expect(sharedFreshness(new Response('<html/>', { headers: { 'content-type': 'text/html', vary: 'Accept-Encoding, Accept-Language' } }))).toBe(0);
    expect(sharedFreshness(new Response('<html/>', { headers: { 'content-type': 'text/html', vary: 'Accept-Language' } }))).toBe(0);
    expect(sharedFreshness(new Response('<html/>', { headers: { 'content-type': 'text/html', vary: '*' } }))).toBe(0);
  });
});
