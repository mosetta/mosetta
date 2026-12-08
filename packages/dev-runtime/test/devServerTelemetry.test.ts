import { afterEach, describe, expect, it } from 'vitest';
import { releaseManifestKeyOf, STORE_INDEX_KEY } from '@mosetta/core/catalog';
import { formatDistributionId, tileArtifactPath } from '@mosetta/core/naming';
import { TelemetryTokenService } from '@mosetta/telemetry/token';
import { createMemoryBuildStore } from '../src/memoryBuildStore';
import { createMemoryFetcher } from '../src/memoryFetcher';
import { createRequestTelemetry, telemetryOf } from '../src/devServerRequestTrace';
import { sseReload } from '../src/devServerSse';
import { handleDevTelemetry } from '../src/devServerTelemetry';
import {
  CURRENT,
  DEV_PROJECT,
  TELEMETRY_BEACON_PATH,
  TELEMETRY_PATH,
} from '../src/devServerTypes';
import type { IDevEnv, IDevRuntimeState } from '../src/devServerTypes';
import {
  abortableDelay,
  addOriginSafely,
  constantTimeEqual,
  extractSingleCookie,
  isIconStorageKey,
  noStoreJson,
  readBoundedStream,
  sha256Hex,
} from '../src/devUtils';

function createRuntimeState(): IDevRuntimeState {
  return {
    worker: null,
    registry: null,
    localFetch: fetch,
  };
}

function createTelemetryEnv(files?: Record<string, string>): IDevEnv {
  return {
    ...(files ? { FILES: createMemoryFetcher(files) } : {}),
  };
}

describe('handleDevTelemetry', () => {
  it('returns null for non-telemetry paths', async () => {
    const state = createRuntimeState();
    const env = createTelemetryEnv();
    const req = new Request('http://127.0.0.1:4100/other');
    const res = await handleDevTelemetry(req, new URL(req.url), { env, state, reqPath: '/other' });
    expect(res).toBeNull();
  });

  it('returns 405 for non-GET requests on query endpoints and non-POST on /emit', async () => {
    const state = createRuntimeState();
    const env = createTelemetryEnv();

    const postQuery = new Request(`http://127.0.0.1:4100${TELEMETRY_PATH}/query`, { method: 'POST' });
    const res1 = await handleDevTelemetry(postQuery, new URL(postQuery.url), {
      env,
      state,
      reqPath: `${TELEMETRY_PATH}/query`,
    });
    expect(res1?.status).toBe(405);
    expect(await res1?.json()).toEqual({ error: { code: 'METHOD_NOT_ALLOWED' } });

    const getEmit = new Request(`http://127.0.0.1:4100${TELEMETRY_PATH}/emit`, { method: 'GET' });
    const res2 = await handleDevTelemetry(getEmit, new URL(getEmit.url), {
      env,
      state,
      reqPath: `${TELEMETRY_PATH}/emit`,
    });
    expect(res2?.status).toBe(405);
    expect(await res2?.json()).toEqual({ error: { code: 'METHOD_NOT_ALLOWED' } });
  });

  it('returns 404 for unknown telemetry sub-paths', async () => {
    const state = createRuntimeState();
    const env = createTelemetryEnv();
    const req = new Request(`http://127.0.0.1:4100${TELEMETRY_PATH}/unknown`);
    const res = await handleDevTelemetry(req, new URL(req.url), {
      env,
      state,
      reqPath: `${TELEMETRY_PATH}/unknown`,
    });
    expect(res?.status).toBe(404);
    expect(await res?.json()).toEqual({ error: { code: 'NOT_FOUND' } });
  });

  it('validates JSON and event name on /emit, and stores normalized events', async () => {
    const state = createRuntimeState();
    const env = createTelemetryEnv();

    const badJsonReq = new Request(`http://127.0.0.1:4100${TELEMETRY_PATH}/emit`, {
      method: 'POST',
      body: '{not-json',
    });
    const badJsonRes = await handleDevTelemetry(badJsonReq, new URL(badJsonReq.url), {
      env,
      state,
      reqPath: `${TELEMETRY_PATH}/emit`,
    });
    expect(badJsonRes?.status).toBe(400);
    expect(await badJsonRes?.json()).toEqual({ error: { code: 'INVALID_JSON' } });

    const emptyNameReq = new Request(`http://127.0.0.1:4100${TELEMETRY_PATH}/emit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '   ' }),
    });
    const emptyNameRes = await handleDevTelemetry(emptyNameReq, new URL(emptyNameReq.url), {
      env,
      state,
      reqPath: `${TELEMETRY_PATH}/emit`,
    });
    expect(emptyNameRes?.status).toBe(400);
    expect(await emptyNameRes?.json()).toEqual({ error: { code: 'INVALID_EVENT' } });

    const emitReq = new Request(`http://127.0.0.1:4100${TELEMETRY_PATH}/emit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'custom.click',
        kind: 'event',
        level: 'warn',
        stage: 'client',
        route: '/checkout',
        tileBrand: 'acme',
        tileName: 'cart',
        attrs: { step: 'confirm', count: 2 },
      }),
    });
    const emitRes = await handleDevTelemetry(emitReq, new URL(emitReq.url), {
      env,
      state,
      reqPath: `${TELEMETRY_PATH}/emit`,
    });
    expect(emitRes?.status).toBe(202);
    expect(await emitRes?.json()).toEqual({ accepted: 1 });

    // Query via base TELEMETRY_PATH (defaulting to /query) and explicit filters
    const queryUrl = new URL(
      `http://127.0.0.1:4100${TELEMETRY_PATH}?name=custom.click&route=/checkout&level=warn&stage=client&kind=event&tileName=cart&attr.step=confirm&attr.bad!key=1&attr.empty=&limit=bad&offset=NaN`,
    );
    const queryRes = await handleDevTelemetry(new Request(queryUrl), queryUrl, {
      env,
      state,
      reqPath: TELEMETRY_PATH,
    });
    expect(queryRes?.status).toBe(200);
    const queryBody = (await queryRes?.json()) as { events: { name: string; route: string }[] };
    expect(queryBody.events.length).toBe(1);
    expect(queryBody.events[0].name).toBe('custom.click');
    expect(queryBody.events[0].route).toBe('/checkout');

    // Also test trailing slash `/telemetry/` and >8 attr filters cap
    const manyAttrs = Array.from({ length: 10 }, (_, i) => `attr.k${i}=v${i}`).join('&');
    const slashUrl = new URL(`http://127.0.0.1:4100${TELEMETRY_PATH}/?${manyAttrs}`);
    const slashRes = await handleDevTelemetry(new Request(slashUrl), slashUrl, {
      env,
      state,
      reqPath: `${TELEMETRY_PATH}/`,
    });
    expect(slashRes?.status).toBe(200);
  });

  it('loads telemetry schema catalog from store index, release manifests, and entity descriptors', async () => {
    const storeIndex = {
      version: 1,
      palettes: {
        '@acme/shop': { latest: '1.0.0', versions: ['1.0.0'] },
        '@acme/missing': { latest: '1.0.0', versions: ['1.0.0'] },
      },
    };
    const cartId = '@acme/shop@1.0.0/cart/component';
    const distId = formatDistributionId('@acme/shop', '1.0.0');
    const manifest = {
      version: 1,
      pkg: '@acme/shop',
      release: '1.0.0',
      entities: [
        {
          id: distId,
          hasPaletteTelemetryEvents: true,
          reference: { type: 'distribution', namespace: '@acme/shop', version: '1.0.0' },
        },
        {
          id: cartId,
          hasTelemetryEvents: true,
          reference: { type: 'component', namespace: '@acme/shop', name: 'cart', version: '1.0.0' },
        },
        {
          id: '@acme/shop@1.0.0/inline/component',
          hasTelemetryEvents: false,
          reference: { type: 'component', namespace: '@acme/shop', name: 'inline', version: '1.0.0' },
          telemetryEvents: [
            { name: 'inline.seen', kind: 'event', stage: 'client', description: 'Inline event', fields: {} },
          ],
        },
        {
          id: '@acme/shop@1.0.0/missing/component',
          hasTelemetryEvents: true,
        },
        {
          id: '',
          hasTelemetryEvents: true,
        },
      ],
    };
    const fullDistDescriptor = {
      id: distId,
      reference: { type: 'distribution', namespace: '@acme/shop', version: '1.0.0' },
      paletteTelemetryEvents: [
        { name: 'shop.palette.init', kind: 'event', stage: 'client', description: 'Palette init', fields: {} },
      ],
    };
    const fullCartDescriptor = {
      id: cartId,
      reference: { type: 'component', namespace: '@acme/shop', name: 'cart', version: '1.0.0' },
      telemetryEvents: [
        {
          name: 'shop.checkout',
          kind: 'event',
          stage: 'client',
          description: 'Checkout submitted',
          fields: { total: { type: 'number' } },
        },
      ],
    };

    const distJsonKey = tileArtifactPath(distId, 'json')!;
    const cartJsonKey = tileArtifactPath(cartId, 'json')!;
    const env = createTelemetryEnv({
      [`${CURRENT}/public/${STORE_INDEX_KEY}`]: JSON.stringify(storeIndex),
      [`${CURRENT}/public/${releaseManifestKeyOf('@acme/shop', '1.0.0')}`]: JSON.stringify(manifest),
      [`${CURRENT}/public/${distJsonKey}`]: JSON.stringify(fullDistDescriptor),
      [`${CURRENT}/public/${cartJsonKey}`]: JSON.stringify(fullCartDescriptor),
    });
    const state = createRuntimeState();

    const schemaReq = new Request(`http://127.0.0.1:4100${TELEMETRY_PATH}/schema`);
    const schemaRes = await handleDevTelemetry(schemaReq, new URL(schemaReq.url), {
      env,
      state,
      reqPath: `${TELEMETRY_PATH}/schema`,
    });
    expect(schemaRes?.status).toBe(200);
    const catalog = (await schemaRes?.json()) as { events: { name: string }[] };
    const names = catalog.events.map((e) => e.name);
    expect(names).toContain('inline.seen');
    expect(names).toContain('shop.checkout');
    expect(names).toContain('shop.palette.init');

    // Emit with non-object attrs (array) against declared event to exercise extractAttrs
    const emitReq = new Request(`http://127.0.0.1:4100${TELEMETRY_PATH}/emit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'inline.seen',
        attrs: ['not-an-object'],
      }),
    });
    const emitRes = await handleDevTelemetry(emitReq, new URL(emitReq.url), {
      env,
      state,
      reqPath: `${TELEMETRY_PATH}/emit`,
    });
    expect(emitRes?.status).toBe(202);
  });

  it('handles malformed store index gracefully when loading telemetry schema', async () => {
    const env = createTelemetryEnv({
      [`${CURRENT}/public/index.json`]: '{corrupted-json',
    });
    const state = createRuntimeState();
    const req = new Request(`http://127.0.0.1:4100${TELEMETRY_PATH}/schema`);
    const res = await handleDevTelemetry(req, new URL(req.url), {
      env,
      state,
      reqPath: `${TELEMETRY_PATH}/schema`,
    });
    expect(res?.status).toBe(200);
    const catalog = (await res?.json()) as { projectId: string };
    expect(catalog.projectId).toBe(DEV_PROJECT);
  });

  it('handles /pipeline, /aggregate, and returns 400 INVALID_QUERY on bad query syntax', async () => {
    const state = createRuntimeState();
    const env = createTelemetryEnv();

    // Seed an event
    const emitReq = new Request(`http://127.0.0.1:4100${TELEMETRY_PATH}/emit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'page.view', route: '/home', attrs: { region: 'eu' } }),
    });
    await handleDevTelemetry(emitReq, new URL(emitReq.url), {
      env,
      state,
      reqPath: `${TELEMETRY_PATH}/emit`,
    });

    const pipeUrl = new URL(`http://127.0.0.1:4100${TELEMETRY_PATH}/pipeline?route=/home&attr.region=eu`);
    const pipeRes = await handleDevTelemetry(new Request(pipeUrl), pipeUrl, {
      env,
      state,
      reqPath: `${TELEMETRY_PATH}/pipeline`,
    });
    expect(pipeRes?.status).toBe(200);

    const aggUrl = new URL(`http://127.0.0.1:4100${TELEMETRY_PATH}/aggregate?q=${encodeURIComponent('| stats count() by name')}`);
    const aggRes = await handleDevTelemetry(new Request(aggUrl), aggUrl, {
      env,
      state,
      reqPath: `${TELEMETRY_PATH}/aggregate`,
    });
    expect(aggRes?.status).toBe(200);

    const badQueryUrl = new URL(`http://127.0.0.1:4100${TELEMETRY_PATH}/query?q=${encodeURIComponent('(((invalid===')}`);
    const badQueryRes = await handleDevTelemetry(new Request(badQueryUrl), badQueryUrl, {
      env,
      state,
      reqPath: `${TELEMETRY_PATH}/query`,
    });
    expect(badQueryRes?.status).toBe(400);
    const badBody = (await badQueryRes?.json()) as { error: { code: string } };
    expect(badBody.error.code).toBe('INVALID_QUERY');
  });

  it('handles beacon OPTIONS and POST ingestion', async () => {
    const state = createRuntimeState();
    const env = createTelemetryEnv();

    const optReq = new Request(`http://127.0.0.1:4100${TELEMETRY_BEACON_PATH}`, { method: 'OPTIONS' });
    const optRes = await handleDevTelemetry(optReq, new URL(optReq.url), {
      env,
      state,
      reqPath: TELEMETRY_BEACON_PATH,
    });
    expect(optRes?.status).toBe(204);

    const tel = telemetryOf(state);
    const token = await TelemetryTokenService.signIngestToken({
      projectId: DEV_PROJECT,
      traceId: '0123456789abcdef0123456789abcdef',
      route: '/home',
      exp: Math.floor(Date.now() / 1000) + 600,
    }, tel.secret);

    const postReq = new Request(`http://127.0.0.1:4100${TELEMETRY_BEACON_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token,
        events: [{ name: 'beacon.ping', kind: 'event', level: 'info', stage: 'client' }],
      }),
    });
    const postRes = await handleDevTelemetry(postReq, new URL(postReq.url), {
      env,
      state,
      reqPath: TELEMETRY_BEACON_PATH,
    });
    expect(postRes?.status).toBe(202);
  });

  it('streams matching events on /tail, rejects invalid filter, and cleans up on abort/cancel', async () => {
    const state = createRuntimeState();
    const env = createTelemetryEnv();

    // Invalid query on /tail
    const badTailUrl = new URL(`http://127.0.0.1:4100${TELEMETRY_PATH}/tail?q=${encodeURIComponent('(((')}`);
    const badTailRes = await handleDevTelemetry(new Request(badTailUrl), badTailUrl, {
      env,
      state,
      reqPath: `${TELEMETRY_PATH}/tail`,
    });
    expect(badTailRes?.status).toBe(400);

    // Filtered tail stream
    const ac = new AbortController();
    const tailUrl = new URL(`http://127.0.0.1:4100${TELEMETRY_PATH}/tail?q=${encodeURIComponent('name = "tail.hit"')}`);
    const tailReq = new Request(tailUrl, { signal: ac.signal });
    const tailRes = await handleDevTelemetry(tailReq, tailUrl, {
      env,
      state,
      reqPath: `${TELEMETRY_PATH}/tail`,
    });
    expect(tailRes?.status).toBe(200);
    expect(tailRes?.headers.get('content-type')).toContain('text/event-stream');

    const reader = tailRes!.body!.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    expect(decoder.decode(first.value)).toContain(': connected');

    // Emit non-matching then matching event
    const missReq = new Request(`http://127.0.0.1:4100${TELEMETRY_PATH}/emit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'tail.miss' }),
    });
    await handleDevTelemetry(missReq, new URL(missReq.url), { env, state, reqPath: `${TELEMETRY_PATH}/emit` });

    const hitReq = new Request(`http://127.0.0.1:4100${TELEMETRY_PATH}/emit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'tail.hit' }),
    });
    await handleDevTelemetry(hitReq, new URL(hitReq.url), { env, state, reqPath: `${TELEMETRY_PATH}/emit` });

    const second = await reader.read();
    expect(decoder.decode(second.value)).toContain('tail.hit');

    ac.abort();
    const ended = await reader.read();
    expect(ended.done).toBe(true);

    // Unfiltered tail stream cancelled by consumer
    const tailUrl2 = new URL(`http://127.0.0.1:4100${TELEMETRY_PATH}/tail`);
    const tailRes2 = await handleDevTelemetry(new Request(tailUrl2), tailUrl2, {
      env,
      state,
      reqPath: `${TELEMETRY_PATH}/tail`,
    });
    const reader2 = tailRes2!.body!.getReader();
    await reader2.read();
    await reader2.cancel();
  });
});

describe('createRequestTelemetry', () => {
  it('skips tracing for workbench and internal __mosetta__ paths and signs client config for app paths', async () => {
    const state = createRuntimeState();

    const wbReq = new Request('http://127.0.0.1:4100/workbench/editor');
    const wbHandle = await createRequestTelemetry(wbReq, new URL(wbReq.url), {
      state,
      reqPath: '/workbench/editor',
    });
    expect(wbHandle.factoryTelemetry).toBeUndefined();
    wbHandle.finish(200);

    const appReq = new Request('http://127.0.0.1:4100/products?page=1', {
      headers: { 'user-agent': 'vitest-agent' },
    });
    const appHandle = await createRequestTelemetry(appReq, new URL(appReq.url), {
      state,
      reqPath: '/products',
    });
    expect(appHandle.factoryTelemetry).toBeDefined();
    const cfg = await appHandle.factoryTelemetry!.clientConfigFor({ route: '/products', pageId: 'p1' });
    expect(cfg.ingestUrl).toBe(TELEMETRY_BEACON_PATH);
    expect(cfg.projectId).toBe(DEV_PROJECT);
    expect(cfg.route).toBe('/products');
    expect(cfg.pageId).toBe('p1');
    expect(cfg.ingestToken).toBeTruthy();
    appHandle.finish(200);
  });
});

describe('sseReload', () => {
  const controllers: AbortController[] = [];

  afterEach(() => {
    while (controllers.length > 0) {
      controllers.pop()!.abort();
    }
  });

  it('pushes status and reload events from BUILD_STORE and respects abort/cancel', async () => {
    const store = createMemoryBuildStore();
    const ac = new AbortController();
    controllers.push(ac);

    const env = { BUILD_STORE: store } as IDevEnv;
    const res = sseReload(env, ac.signal);
    expect(res.headers.get('content-type')).toBe('text/event-stream');

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    const initChunk = decoder.decode((await reader.read()).value);
    expect(initChunk).toContain('retry: 1000');
    expect(initChunk).toContain('event: status');

    // Same status does not emit duplicate frame
    store.report('build', null);
    // Changed status emits frame
    store.report('build', 'boom');
    const statusChunk = decoder.decode((await reader.read()).value);
    expect(statusChunk).toContain('boom');

    // Reload emits reload frame
    store.bumpReload();
    const reloadChunk = decoder.decode((await reader.read()).value);
    expect(reloadChunk).toContain('data: reload');

    ac.abort();
    expect((await reader.read()).done).toBe(true);
  });

  it('closes immediately when BUILD_STORE stream receives an already-aborted signal', async () => {
    const store = createMemoryBuildStore();
    const ac = new AbortController();
    ac.abort();

    const res = sseReload({ BUILD_STORE: store }, ac.signal);
    const reader = res.body!.getReader();
    await reader.read(); // initial frame
    expect((await reader.read()).done).toBe(true);
  });

  it('cleans up BUILD_STORE listener on stream cancel', async () => {
    const store = createMemoryBuildStore();
    const res = sseReload({ BUILD_STORE: store });
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    // Should not throw when store emits after cancel
    store.bumpReload();
  });

  it('polls FILES for reload stamp and dev.json status when BUILD_STORE is absent', async () => {
    let stamp = '1';
    let devJson = '{bad-json';
    const env = {
      FILES: {
        fetch: (input) => {
          const pathname = new URL(typeof input === 'string' ? input : input.url).pathname;
          if (pathname === '/reload') return Promise.resolve(new Response(stamp, { status: 200 }));
          if (pathname === '/dev.json') return Promise.resolve(new Response(devJson, { status: 200 }));
          return Promise.resolve(new Response(null, { status: 404 }));
        },
      },
    } as IDevEnv;

    const ac = new AbortController();
    controllers.push(ac);
    const res = sseReload(env, ac.signal);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    const retryFrame = decoder.decode((await reader.read()).value);
    expect(retryFrame).toContain('retry: 1000');

    // Malformed dev.json falls back to {"ok":true}
    const statusFrame = decoder.decode((await reader.read()).value);
    expect(statusFrame).toContain('{"ok":true}');

    // Update both reload stamp and valid dev.json
    stamp = '2';
    devJson = JSON.stringify({ ok: false, error: 'compile error' });
    const updateFrame = decoder.decode((await reader.read()).value);
    expect(updateFrame).toContain('compile error');
    expect(updateFrame).toContain('data: reload');

    ac.abort();
    expect((await reader.read()).done).toBe(true);
  });

  it('handles missing reload/dev.json and cancel in polling mode', async () => {
    const env = {
      FILES: createMemoryFetcher({}),
    } as IDevEnv;
    const res = sseReload(env);
    const reader = res.body!.getReader();
    await reader.read(); // retry
    await reader.read(); // default status
    await reader.cancel();
  });
});

describe('devUtils helpers', () => {
  it('reads bounded streams within limit, returns null on overflow, and handles null body', async () => {
    expect(await readBoundedStream(null, 10)).toEqual(new Uint8Array(0));

    const okStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.enqueue(new Uint8Array([3, 4]));
        controller.close();
      },
    });
    expect(await readBoundedStream(okStream, 4)).toEqual(new Uint8Array([1, 2, 3, 4]));

    let cancelled = false;
    let pulls = 0;
    const bigStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array([1, 2, 3]));
        if (pulls >= 5) controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    expect(await readBoundedStream(bigStream, 4)).toBeNull();
    expect(cancelled).toBe(true);
  });

  it('resolves abortableDelay immediately on pre-aborted signal, early on abort, and normally on timeout', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    await abortableDelay(5000, preAborted.signal);

    const midAbort = new AbortController();
    const start = Date.now();
    setTimeout(() => midAbort.abort(), 15);
    await abortableDelay(5000, midAbort.signal);
    expect(Date.now() - start).toBeLessThan(1000);

    await abortableDelay(5);
  });

  it('covers origin parsing, constant-time compare, cookies, icon keys, noStoreJson, and sha256Hex', async () => {
    const origins = new Set<string>();
    addOriginSafely(origins, undefined);
    addOriginSafely(origins, 'not a url');
    addOriginSafely(origins, 'http://localhost:4100/path');
    expect([...origins]).toEqual(['http://localhost:4100']);

    expect(constantTimeEqual('abc', 'abc')).toBe(true);
    expect(constantTimeEqual('abc', 'abd')).toBe(false);
    expect(constantTimeEqual('abc', 'ab')).toBe(false);

    const reqSingle = new Request('http://localhost/', { headers: { cookie: 'a=1; tok=xyz; b=2' } });
    expect(extractSingleCookie(reqSingle, 'tok')).toBe('xyz');
    const reqDup = new Request('http://localhost/', { headers: { cookie: 'tok=1; tok=2' } });
    expect(extractSingleCookie(reqDup, 'tok')).toBeNull();
    expect(extractSingleCookie(new Request('http://localhost/'), 'tok')).toBeNull();

    expect(isIconStorageKey('icons/0123456789ab.json')).toBe(true);
    expect(isIconStorageKey('icons/not-hex.json')).toBe(false);

    const jsonRes = noStoreJson(201, { ok: true });
    expect(jsonRes.status).toBe(201);
    expect(jsonRes.headers.get('cache-control')).toBe('no-store');
    expect(await jsonRes.json()).toEqual({ ok: true });

    expect(await sha256Hex('hello')).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
  });
});
