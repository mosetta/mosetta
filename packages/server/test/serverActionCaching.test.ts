import { describe, expect, it, vi } from 'vitest';
import type { ILineInstruction } from '@mosetta/router/core';
import { DEGRADED_HEADER, ISOLATE_ENTRY_MODULE } from '@mosetta/router/core';
import { IDENTITY_HEADER } from '@mosetta/server-action/core';
import type { IServerActionCacheConfig } from '@mosetta/server-action/core';
import { RequestTrace } from '@mosetta/telemetry-core';
import { canonicalArgsHashOf, publicActionInwardHeaders } from '../src/factory/actionCache';
import { runAndCacheAnswer } from '../src/factory/gateAnswer';
import type { IGateDeps, ILineChosen, ISiteAsked } from '../src/factory/gateRouting';
import type { IGrants } from '../src/factory/shared';
import { LruCache } from '../src/internal/lruCache';
import { ServerTiming } from '../src/serverTiming';
import type { IResponseCache } from '../src/types';

function makeResponseCache(): IResponseCache & {
  entries: Map<string, Response>;
  matchCalls: number;
  putCalls: number;
} {
  const entries = new Map<string, Response>();
  const cache = {
    entries,
    matchCalls: 0,
    putCalls: 0,
    match(req: Request) {
      cache.matchCalls += 1;
      return Promise.resolve(entries.get(req.url)?.clone());
    },
    put(req: Request, res: Response) {
      cache.putCalls += 1;
      entries.set(req.url, res.clone());
      return Promise.resolve();
    },
  };
  return cache;
}

function makeActionContext(options: {
  request: Request;
  cache: IResponseCache | null;
  actionCache?: IServerActionCacheConfig | null;
  scope?: string;
  selector?: string;
  moduleId?: string;
  actionName?: string;
  integrity?: string;
  epoch?: string;
  viewKey?: string | null;
  runLearning: ReturnType<typeof vi.fn>;
}) {
  const moduleId = options.moduleId ?? '@acme/rates@1.0.0/fx/server';
  const actionName = options.actionName ?? 'getRates';
  const deps = {
    scope: options.scope ?? 'proj-1',
    mosaicCache: options.cache,
    knowledge: { keptCatalog: () => ({}) },
    lines: { runLearning: options.runLearning },
    blocks: {},
    engines: new LruCache<string, string>(10),
  } as unknown as IGateDeps;

  const iso: ILineInstruction = {
    cacheId: `sa:${moduleId}`,
    modules: {
      [ISOLATE_ENTRY_MODULE]: {
        store: 'provider-private',
        path: `${moduleId}.js`,
        ...(options.integrity ? { integrity: options.integrity } : {}),
      },
    },
    data: {},
  };
  const site = {
    selector: options.selector ?? 'https://code.mosetta.dev/projects/proj-1/',
    registry: [],
    manager: {},
    resolver: {},
    override: null,
    tab: null,
    epoch: options.epoch ?? 'ep-1',
    generation: null,
    manifest: undefined,
  } as unknown as ISiteAsked;
  const line: ILineChosen = {
    iso,
    url: new URL(options.request.url),
    preview: false,
    isPrivate: false,
    address: 'demo.mosetta.dev',
    disabled: [],
    vouched: null,
    block: null,
    endpointWord: null,
    actionName,
    actionCache: options.actionCache ?? null,
  };
  const pending: Promise<unknown>[] = [];
  return {
    deps,
    pending,
    ctx: {
      request: options.request,
      site,
      line,
      grants: { viewKey: options.viewKey ?? null } as IGrants,
      timing: new ServerTiming(),
      waitUntil: (p: Promise<unknown>) => {
        pending.push(p); 
      },
      telemetry: { trace: new RequestTrace({ traceId: 't-sa', service: 'gate', operation: 'POST' }) },
    },
  };
}

describe('PM-0086 ServerAction declarative caching in FactoryGate', () => {
  it('caches cache.server action across users, strips Cookie/Authorization/IDENTITY_HEADER, canonicalizes JSON args, and invalidates on palette version bump', async () => {
    const cache = makeResponseCache();
    const seenHeaders: Array<{ cookie: string | null; auth: string | null; identity: string | null; custom: string | null }> = [];
    let runs = 0;

    const runLearning = vi.fn().mockImplementation(async (opts: { replay: (f: Record<string, unknown>) => Request }) => {
      runs += 1;
      const req = opts.replay({});
      seenHeaders.push({
        cookie: req.headers.get('cookie'),
        auth: req.headers.get('authorization'),
        identity: req.headers.get(IDENTITY_HEADER),
        custom: req.headers.get('x-custom-secret'),
      });
      const body = await req.json() as { base: string; symbols: string[] };
      return Response.json({ run: runs, base: body.base, symbols: body.symbols }, {
        headers: { 'x-mosetta-trace-id': `trace-run-${runs}` },
      });
    });

    // 1) User A calls with cookies, auth, identity, and custom header -> MISS, all personal headers stripped
    const reqA = makeActionContext({
      cache,
      runLearning,
      actionCache: { server: { ttlSec: 300 } },
      request: new Request('https://demo.mosetta.dev/api/server-action/@acme/rates@1.0.0/fx/server/getRates', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: 'session=alice; _ga=1',
          authorization: 'Bearer alice-jwt',
          [IDENTITY_HEADER]: '{"id":"alice"}',
          'x-custom-secret': 'leak-me',
        },
        body: JSON.stringify({ symbols: ['EUR', 'GBP'], base: 'USD' }),
      }),
    });
    const resA = await runAndCacheAnswer(reqA.deps, reqA.ctx);
    await Promise.all(reqA.pending);
    expect(resA.status).toBe(200);
    expect(await resA.json()).toEqual({ run: 1, base: 'USD', symbols: ['EUR', 'GBP'] });
    expect(resA.headers.get('cache-control')).toBe('private, no-store');
    expect(seenHeaders).toEqual([{ cookie: null, auth: null, identity: null, custom: null }]);
    expect(runs).toBe(1);

    // 2) User B calls with DIFFERENT cookies/identity and REORDERED JSON keys -> HIT (worker NOT invoked!)
    const reqB = makeActionContext({
      cache,
      runLearning,
      actionCache: { server: { ttlSec: 300 } },
      request: new Request('https://demo.mosetta.dev/api/server-action/@acme/rates@1.0.0/fx/server/getRates', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: 'session=bob',
          authorization: 'Bearer bob-jwt',
          [IDENTITY_HEADER]: '{"id":"bob"}',
        },
        body: '{ "base": "USD", "symbols": ["EUR", "GBP"] }',
      }),
    });
    const resB = await runAndCacheAnswer(reqB.deps, reqB.ctx);
    expect(resB.status).toBe(200);
    expect(await resB.json()).toEqual({ run: 1, base: 'USD', symbols: ['EUR', 'GBP'] });
    expect(resB.headers.get('cache-control')).toBe('private, no-store');
    expect(resB.headers.get('x-mosetta-trace-id')).toBeNull();
    expect(runs).toBe(1);

    // 3) Different arguments -> MISS
    const reqDiffArgs = makeActionContext({
      cache,
      runLearning,
      actionCache: { server: { ttlSec: 300 } },
      request: new Request('https://demo.mosetta.dev/api/server-action/@acme/rates@1.0.0/fx/server/getRates', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ base: 'EUR', symbols: ['USD'] }),
      }),
    });
    const resDiff = await runAndCacheAnswer(reqDiffArgs.deps, reqDiffArgs.ctx);
    await Promise.all(reqDiffArgs.pending);
    expect(await resDiff.json()).toEqual({ run: 2, base: 'EUR', symbols: ['USD'] });
    expect(runs).toBe(2);

    // 4) Different project scope -> isolated cache key (MISS)
    const reqOtherProject = makeActionContext({
      cache,
      runLearning,
      scope: 'proj-2',
      selector: 'https://code.mosetta.dev/projects/proj-2/',
      actionCache: { server: { ttlSec: 300 } },
      request: new Request('https://other.mosetta.dev/api/server-action/@acme/rates@1.0.0/fx/server/getRates', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ base: 'USD', symbols: ['EUR', 'GBP'] }),
      }),
    });
    const resOther = await runAndCacheAnswer(reqOtherProject.deps, reqOtherProject.ctx);
    await Promise.all(reqOtherProject.pending);
    expect(await resOther.json()).toEqual({ run: 3, base: 'USD', symbols: ['EUR', 'GBP'] });
    expect(runs).toBe(3);

    // 5) Palette version upgrade (1.0.0 -> 1.0.1) -> automatic cache key change (MISS)
    const reqV2 = makeActionContext({
      cache,
      runLearning,
      moduleId: '@acme/rates@1.0.1/fx/server',
      actionCache: { server: { ttlSec: 300 } },
      request: new Request('https://demo.mosetta.dev/api/server-action/@acme/rates@1.0.1/fx/server/getRates', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ base: 'USD', symbols: ['EUR', 'GBP'] }),
      }),
    });
    const resV2 = await runAndCacheAnswer(reqV2.deps, reqV2.ctx);
    await Promise.all(reqV2.pending);
    expect(await resV2.json()).toEqual({ run: 4, base: 'USD', symbols: ['EUR', 'GBP'] });
    expect(runs).toBe(4);
  });

  it('supports combined server + client caching: stores public TTL in IResponseCache and serves private max-age/swr on MISS and HIT', async () => {
    const cache = makeResponseCache();
    let runs = 0;
    const runLearning = vi.fn().mockImplementation(() => {
      runs += 1;
      return Promise.resolve(Response.json({ run: runs }));
    });
    const policy: IServerActionCacheConfig = { server: { ttlSec: 300 }, client: { ttlSec: 60, swrSec: 180 } };

    const first = makeActionContext({
      cache,
      runLearning,
      actionCache: policy,
      request: new Request('https://demo.mosetta.dev/api/server-action/@acme/rates@1.0.0/fx/server/getRates', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
    });
    const res1 = await runAndCacheAnswer(first.deps, first.ctx);
    await Promise.all(first.pending);
    expect(res1.status).toBe(200);
    expect(res1.headers.get('cache-control')).toBe('private, max-age=60, stale-while-revalidate=180');
    // Stored entry in shared cache uses server TTL (public, max-age=300)
    const stored = [...cache.entries.values()][0];
    expect(stored?.headers.get('cache-control')).toBe('public, max-age=300');

    const second = makeActionContext({
      cache,
      runLearning,
      actionCache: policy,
      request: new Request('https://demo.mosetta.dev/api/server-action/@acme/rates@1.0.0/fx/server/getRates', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
    });
    const res2 = await runAndCacheAnswer(second.deps, second.ctx);
    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual({ run: 1 });
    expect(res2.headers.get('cache-control')).toBe('private, max-age=60, stale-while-revalidate=180');
    expect(runs).toBe(1);
  });

  it('never caches error, degraded, or Set-Cookie responses and keeps cache.client personalized actions out of IResponseCache', async () => {
    const cache = makeResponseCache();
    const responses = [
      Response.json({ error: { code: 'BOOM' } }, { status: 500 }),
      Response.json({ partial: true }, { status: 200, headers: { [DEGRADED_HEADER]: '1' } }),
      Response.json({ ok: true }, { status: 200, headers: { 'set-cookie': 'a=1' } }),
    ];
    let idx = 0;
    const runLearning = vi.fn().mockImplementation(() => Promise.resolve(responses[idx++]));

    for (let i = 0; i < responses.length; i += 1) {
      const ctx = makeActionContext({
        cache,
        runLearning,
        actionCache: { server: { ttlSec: 300 }, client: { ttlSec: 60 } },
        request: new Request('https://demo.mosetta.dev/api/server-action/@acme/rates@1.0.0/fx/server/getRates', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ attempt: i }),
        }),
      });
      const res = await runAndCacheAnswer(ctx.deps, ctx.ctx);
      await Promise.all(ctx.pending);
      if (i < 2) expect(res.headers.get('cache-control')).toBe('private, no-store');
    }
    expect(cache.putCalls).toBe(0);

    // cache.client ONLY: receives full cookies/identity, bypasses shared IResponseCache completely, emits private max-age
    let seenCookie: string | null = null;
    let seenIdentity: string | null = null;
    const personalRun = vi.fn().mockImplementation((opts: { replay: (f: Record<string, unknown>) => Request }) => {
      const req = opts.replay({});
      seenCookie = req.headers.get('cookie');
      seenIdentity = req.headers.get(IDENTITY_HEADER);
      return Promise.resolve(Response.json({ user: 'alice' }));
    });
    const clientOnly = makeActionContext({
      cache,
      runLearning: personalRun,
      actionCache: { client: { ttlSec: 60, swrSec: 300 } },
      request: new Request('https://demo.mosetta.dev/api/server-action/@acme/app@1.0.0/me/server/profile', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: 'app=1', [IDENTITY_HEADER]: '{"id":"alice"}' },
        body: '{}',
      }),
    });
    const beforeMatch = cache.matchCalls;
    const resPersonal = await runAndCacheAnswer(clientOnly.deps, clientOnly.ctx);
    await Promise.all(clientOnly.pending);
    expect(resPersonal.status).toBe(200);
    expect(resPersonal.headers.get('cache-control')).toBe('private, max-age=60, stale-while-revalidate=300');
    expect(seenCookie).toBe('app=1');
    expect(seenIdentity).toBe('{"id":"alice"}');
    expect(cache.matchCalls).toBe(beforeMatch);
    expect(cache.putCalls).toBe(0);
  });

  it('strips personal headers even when mosaicCache is null (dev-runtime parity) and hashes canonical JSON args stably', async () => {
    const headers = publicActionInwardHeaders(new Headers({
      accept: 'application/json',
      'content-type': 'application/json',
      cookie: 'session=abc',
      authorization: 'Bearer secret',
      [IDENTITY_HEADER]: '{"id":"u1"}',
      'accept-language': 'ru',
      'x-custom': 'val',
    }));
    expect(headers.get('accept')).toBe('application/json');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('cookie')).toBeNull();
    expect(headers.get('authorization')).toBeNull();
    expect(headers.get(IDENTITY_HEADER)).toBeNull();
    expect(headers.get('accept-language')).toBeNull();
    expect(headers.get('x-custom')).toBeNull();

    const h1 = await canonicalArgsHashOf({ body: '{"b":2,"a":{"y":1,"x":0}}', contentType: 'application/json' });
    const h2 = await canonicalArgsHashOf({ body: '{ "a": { "x": 0, "y": 1 }, "b": 2 }', contentType: 'application/json' });
    const h3 = await canonicalArgsHashOf({ body: '{"a":{"x":0,"y":2},"b":2}', contentType: 'application/json' });
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
  });
});
