import { afterEach, describe, expect, it } from 'vitest';
import { TelemetrySanitizer } from '@mosetta/telemetry-core';
import { DevLogBuffer } from '../src/devLogBuffer';
import { TelemetryTokenService } from '@mosetta/telemetry-core/token';
import { createMemoryBuildStore } from '../src/memoryBuildStore';
import { createMemoryFetcher } from '../src/memoryFetcher';
import { createRequestTelemetry, telemetryOf } from '../src/devServerRequestTrace';
import { sseReload } from '../src/devServerSse';
import { handleDevTelemetry } from '../src/devServerTelemetry';
import {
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

describe('development logs', () => {
  it('receives a signed browser batch and reads it through the same filter as the CLI', async () => {
    const state = createRuntimeState();
    const url = new URL(TELEMETRY_BEACON_PATH, 'http://localhost');
    const { secret, store } = telemetryOf(state);
    const token = await TelemetryTokenService.signIngestToken({
      traceId: 'trace-a', projectId: DEV_PROJECT, exp: Math.floor(Date.now() / 1000) + 60,
    }, secret);
    const send = (body: string) => handleDevTelemetry(new Request(url, { method: 'POST', body }), url, { state, reqPath: url.pathname });
    const tail = store.tail(new URLSearchParams({ level: 'warn' }), new AbortController().signal).body!.getReader();
    await tail.read();
    expect((await send('bad'))?.status).toBe(400);
    expect((await send('x'.repeat(33000)))?.status).toBe(413);
    expect((await send(JSON.stringify({ token: 'bad', events: [{ name: 'client.test' }] })))?.status).toBe(403);
    const events = [{ name: 'client.test', level: 'warn', projectId: 'foreign', attrs: { password: 'secret' } }];
    expect((await send(JSON.stringify({ token, events })))?.status).toBe(202);
    expect(new TextDecoder().decode((await tail.read()).value)).toContain('client.test');
    await tail.cancel();
    const recent = new URL(TELEMETRY_PATH + '/recent?traceId=trace-a', url);
    const response = await handleDevTelemetry(new Request(recent), recent, { state, reqPath: recent.pathname });
    const result = await response!.json();
    expect(result).toMatchObject({ events: [{ projectId: DEV_PROJECT, stage: 'client', name: 'client.test' }] });
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(store.read(new URLSearchParams({ level: 'error' }))).toEqual([]);
  });

  it('evicts the oldest entry and returns the most recent records first', () => {
    const logs = new DevLogBuffer(2);
    for (const name of ['one', 'two', 'three']) logs.emit([TelemetrySanitizer.normalizeEvent({ name })!]);
    expect(logs.read(new URLSearchParams()).map((entry) => entry.name)).toEqual(['three', 'two']);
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
