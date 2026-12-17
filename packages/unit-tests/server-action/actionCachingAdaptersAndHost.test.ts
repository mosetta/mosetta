import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseTileId, tileArtifactPath } from '@mosetta/core/naming';
import { buildSideCatalog } from '../../runtime/src/catalog';
import { IDENTITY_HEADER } from '../../server-action/src/core/core';
import type { IServerActionCacheConfig } from '../../server-action/src/core/core';
import { FactoryGate } from '../../server/src/FactoryGate';
import type { IResponseCache, IWorkerLoader } from '../../server/src/types';
import { createHostExecution } from '../../host-platform/src/host/hostActionExecution';
import type { IHostConfig } from '../../host-platform/src/host/hostConfigTypes';
import { FsResponseCache } from '../../vps/src/fsResponseCache';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface IFakeCatalogAction {
  readonly name: string;
  readonly cache?: IServerActionCacheConfig;
}

function makeProviderFetch(options: {
  readonly origin: string;
  readonly version: string;
  readonly actions: readonly IFakeCatalogAction[];
}): typeof fetch {
  const serverCode = 'export default { fetch() { return new Response("ok"); } };';
  const fullId = `@acme/rates@${options.version}/fx/server`;
  const parsedId = parseTileId(fullId)!;
  const codeKey = tileArtifactPath(parsedId, 'mjs');
  const descKey = tileArtifactPath(parsedId, 'json');
  const descObj = {
    id: fullId,
    reference: { namespace: '@acme/rates', name: 'fx', type: 'server', version: options.version },
    assets: [],
    dependencies: [],
    offers: {
      actions: options.actions.map((a) => ({
        name: a.name,
        description: a.name,
        input: { type: 'object' },
        capabilities: [],
        ...(a.cache ? { cache: a.cache } : {}),
      })),
      handlers: [],
    },
  };
  const privateCatalog = buildSideCatalog([descObj], { includeDeps: false });
  const publicCatalog = buildSideCatalog([], { includeDeps: true });

  const files = new Map<string, string>([
    [`${options.origin}/index.json`, JSON.stringify(publicCatalog.index)],
    [`${options.origin}/deps/index.json`, JSON.stringify(publicCatalog.depsIndex)],
    [`${options.origin}/private/index.json`, JSON.stringify(privateCatalog.index)],
    [`${options.origin}/private/${codeKey}`, serverCode],
    [`${options.origin}/private/${descKey}`, JSON.stringify(descObj)],
  ]);
  for (const [k, v] of privateCatalog.manifests) {
    files.set(`${options.origin}/private/${k}`, JSON.stringify(v));
  }

  return (input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const hit = files.get(url);
    if (hit !== undefined) {
      return Promise.resolve(new Response(hit, {
        status: 200,
        headers: {
          'content-type': url.endsWith('.json') ? 'application/json' : 'text/javascript',
          etag: `"v-${options.version}"`,
        },
      }));
    }
    return Promise.resolve(new Response('not found', { status: 404 }));
  };
}

function makeCfStyleCache(): IResponseCache & { actionPuts: number; actionHits: number } {
  const store = new Map<string, Response>();
  const cache = {
    actionPuts: 0,
    actionHits: 0,
    match(request: Request): Promise<Response | undefined> {
      if (request.method !== 'GET') return Promise.reject(new TypeError('Cloudflare caches.default only supports GET'));
      const found = store.get(request.url);
      if (found && request.url.includes('/__mosetta__/action-cache')) cache.actionHits += 1;
      return Promise.resolve(found?.clone());
    },
    put(request: Request, response: Response): Promise<void> {
      if (request.method !== 'GET') return Promise.reject(new TypeError('Cloudflare caches.default only supports GET'));
      if (request.url.includes('/__mosetta__/action-cache')) cache.actionPuts += 1;
      store.set(request.url, response.clone());
      return Promise.resolve();
    },
  };
  return cache;
}

describe('PM-0086 FactoryGate + host admission across VPS FsResponseCache, CF caches.default, and dev-runtime', () => {
  it('serves cache.server hits from real VPS FsResponseCache on disk without invoking the worker isolate', async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-fs-action-cache-'));
    tempDirs.push(cacheDir);
    const fsCache = new FsResponseCache({ dir: cacheDir });

    const origin = 'https://code.mosetta.link';
    let workerInvocations = 0;
    const seenHeaders: Array<{ cookie: string | null; auth: string | null; identity: string | null }> = [];
    const loader: IWorkerLoader = {
      get: () => ({
        getEntrypoint: () => ({
          fetch: async (request: Request) => {
            workerInvocations += 1;
            seenHeaders.push({
              cookie: request.headers.get('cookie'),
              auth: request.headers.get('authorization'),
              identity: request.headers.get(IDENTITY_HEADER),
            });
            const input = await request.json() as { pair: string };
            return Response.json({ pair: input.pair, run: workerInvocations });
          },
        }),
      }),
    };

    const gate = new FactoryGate(
      loader,
      `${origin}/`,
      makeProviderFetch({
        origin,
        version: '1.0.0',
        actions: [{ name: 'getRate', cache: { server: { ttlSec: 300 }, client: { ttlSec: 60, swrSec: 120 } } }],
      }),
      null,
      fsCache,
      'project-vps',
    );
    const pending: Promise<unknown>[] = [];
    const waitUntil = (work: Promise<unknown>) => {
      pending.push(work); 
    };

    // 1) User A -> MISS, writes to VPS disk cache, personal headers stripped
    const res1 = await gate.fetch(new Request('https://shop.mosetta.link/api/server-action/@acme/rates@1.0.0/fx/server/getRate', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'session=alice',
        authorization: 'Bearer alice',
        [IDENTITY_HEADER]: '{"id":"alice"}',
      },
      body: JSON.stringify({ pair: 'EURUSD', extra: 1 }),
    }), undefined, undefined, waitUntil);
    await Promise.all(pending);

    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ pair: 'EURUSD', run: 1 });
    expect(res1.headers.get('cache-control')).toBe('private, max-age=60, stale-while-revalidate=120');
    expect(seenHeaders).toEqual([{ cookie: null, auth: null, identity: null }]);
    expect(fsCache.stats().entries).toBeGreaterThanOrEqual(1);
    const diskReadsBeforeHit = fsCache.stats().diskReads;
    expect(workerInvocations).toBe(1);

    // 2) User B with reordered JSON keys -> HIT straight from VPS disk cache (0 worker invocations)
    const res2 = await gate.fetch(new Request('https://shop.mosetta.link/api/server-action/@acme/rates@1.0.0/fx/server/getRate', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'session=bob',
        authorization: 'Bearer bob',
        [IDENTITY_HEADER]: '{"id":"bob"}',
      },
      body: '{ "extra": 1, "pair": "EURUSD" }',
    }), undefined, undefined, waitUntil);

    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual({ pair: 'EURUSD', run: 1 });
    expect(res2.headers.get('cache-control')).toBe('private, max-age=60, stale-while-revalidate=120');
    expect(workerInvocations).toBe(1);
    expect(fsCache.stats().diskReads).toBe(diskReadsBeforeHit + 1);
  });

  it('works with CF GET-only caches.default semantics and host-platform admission (skips identity for cache.server, preserves cache.client on private scope)', async () => {
    const cfCache = makeCfStyleCache();
    const origin = 'https://code.mosetta.dev';
    let workerInvocations = 0;
    const seenIdentity: Array<string | null> = [];
    const loader: IWorkerLoader = {
      get: () => ({
        getEntrypoint: () => ({
          fetch: (request: Request) => {
            workerInvocations += 1;
            seenIdentity.push(request.headers.get(IDENTITY_HEADER));
            return Promise.resolve(Response.json({ invocation: workerInvocations }));
          },
        }),
      }),
    };

    const gate = new FactoryGate(
      loader,
      `${origin}/`,
      makeProviderFetch({
        origin,
        version: '1.0.0',
        actions: [
          { name: 'publicCatalog', cache: { server: { ttlSec: 300 } } },
          { name: 'myAnalytics', cache: { client: { ttlSec: 45, swrSec: 90 } } },
        ],
      }),
      null,
      cfCache,
      'project-cf',
    );

    const admitIdentitySpy = vi.fn((req: Request) => {
      const headers = new Headers(req.headers);
      headers.set(IDENTITY_HEADER, JSON.stringify({ id: 'alice' }));
      return Promise.resolve(new Request(req, { headers }));
    });
    const hostConfig = {
      projectId: 'project-cf',
      providers: [],
      editPages: [],
      people: new Map(),
      identity: {
        caller: () => Promise.resolve(null),
        inward: admitIdentitySpy,
        browserSession: () => Promise.resolve(null),
        interactive: () => Promise.resolve(null),
      },
      execution: (req: Request) => Promise.resolve({
        request: req,
        personal: { fetch: () => Promise.resolve(new Response('ok')) },
      }),
    } as unknown as IHostConfig;
    const execution = createHostExecution(hostConfig);
    const pending: Promise<unknown>[] = [];
    const waitUntil = (work: Promise<unknown>) => {
      pending.push(work); 
    };

    // 1) Public cache.server action: host skips identity admission, caches in CF GET-only cache
    const r1 = await gate.fetch(new Request('https://shop.mosetta.dev/api/server-action/@acme/rates@1.0.0/fx/server/publicCatalog', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'session=alice' },
      body: '{"page":1}',
    }), undefined, undefined, waitUntil, undefined, undefined, undefined, undefined, execution);
    await Promise.all(pending);
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ invocation: 1 });
    expect(r1.headers.get('cache-control')).toBe('private, no-store');
    expect(admitIdentitySpy).not.toHaveBeenCalled();
    expect(seenIdentity).toEqual([null]);
    expect(cfCache.actionPuts).toBe(1);

    // Second call hits CF cache without invoking worker or identity
    const r2 = await gate.fetch(new Request('https://shop.mosetta.dev/api/server-action/@acme/rates@1.0.0/fx/server/publicCatalog', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'session=bob' },
      body: '{"page":1}',
    }), undefined, undefined, waitUntil, undefined, undefined, undefined, undefined, execution);
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ invocation: 1 });
    expect(cfCache.actionHits).toBe(1);
    expect(workerInvocations).toBe(1);

    // 2) Personal cache.client action WITH private scope (context.personal): identity IS admitted,
    //    shared CF cache is NEVER touched, and Cache-Control keeps private, max-age=45, stale-while-revalidate=90!
    const rPersonal = await gate.fetch(new Request('https://shop.mosetta.dev/api/server-action/@acme/rates@1.0.0/fx/server/myAnalytics', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'session=alice' },
      body: '{}',
    }), undefined, undefined, waitUntil, undefined, undefined, undefined, undefined, execution);
    await Promise.all(pending);
    expect(rPersonal.status).toBe(200);
    expect(rPersonal.headers.get('cache-control')).toBe('private, max-age=45, stale-while-revalidate=90');
    expect(admitIdentitySpy).toHaveBeenCalledTimes(1);
    expect(seenIdentity[1]).toBe('{"id":"alice"}');
    expect(cfCache.actionPuts).toBe(1);
  });

  it('dev-runtime parity (mosaicCache: null): still strips personal headers on cache.server and emits private max-age on cache.client', async () => {
    const origin = 'https://dev.local';
    const seen: Array<{ action: string; cookie: string | null; identity: string | null }> = [];
    const loader: IWorkerLoader = {
      get: () => ({
        getEntrypoint: () => ({
          fetch: (request: Request) => {
            const action = new URL(request.url).pathname.split('/').pop() ?? '';
            seen.push({
              action,
              cookie: request.headers.get('cookie'),
              identity: request.headers.get(IDENTITY_HEADER),
            });
            return Promise.resolve(Response.json({ action }));
          },
        }),
      }),
    };

    const gate = new FactoryGate(
      loader,
      `${origin}/`,
      makeProviderFetch({
        origin,
        version: '1.0.0',
        actions: [
          { name: 'publicRates', cache: { server: { ttlSec: 60 } } },
          { name: 'personalFeed', cache: { client: { ttlSec: 30 } } },
        ],
      }),
      null,
      null,
      'dev:local',
    );

    const resPub = await gate.fetch(new Request('http://localhost:4321/api/server-action/@acme/rates@1.0.0/fx/server/publicRates', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'session=dev', [IDENTITY_HEADER]: '{"id":"dev"}' },
      body: '{}',
    }));
    expect(resPub.status).toBe(200);
    expect(resPub.headers.get('cache-control')).toBe('private, no-store');

    const resPriv = await gate.fetch(new Request('http://localhost:4321/api/server-action/@acme/rates@1.0.0/fx/server/personalFeed', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'session=dev', [IDENTITY_HEADER]: '{"id":"dev"}' },
      body: '{}',
    }));
    expect(resPriv.status).toBe(200);
    expect(resPriv.headers.get('cache-control')).toBe('private, max-age=30');

    expect(seen).toEqual([
      { action: 'publicRates', cookie: null, identity: null },
      { action: 'personalFeed', cookie: 'session=dev', identity: '{"id":"dev"}' },
    ]);
  });
});
