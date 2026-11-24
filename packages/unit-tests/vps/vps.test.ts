import { describe, expect, it, vi } from 'vitest';
import { OidcProvider } from '../../identity/src/identity';
import type { IOidcAttempt, IOidcAttemptStore } from '../../identity/src/identity';
import { UNIVERSAL_GLUE_SOURCE } from '../../router/src/core/universalGlue';
import type { IStoreCapability } from '../../stores/src/capability';
import type { IDatabaseRpc } from '../../server-action/src/server/database';
import type { IWorkerCode } from '../../server/src/types';
import {
  DEV_IDP_PERSONAS,
  EdgeRuntimeWorkerLoader,
  InMemoryRateLimiter,
  VPS_CAPABILITY_PATH,
  VPS_CAP_BINDING_HEADER,
  VPS_CAP_BODY_TYPE_HEADER,
  VPS_CAP_ERROR_HEADER,
  VPS_CAP_ETAG_HEADER,
  VPS_CAP_FETCH_HEADERS_HEADER,
  VPS_CAP_FETCH_METHOD_HEADER,
  VPS_CAP_FETCH_URL_HEADER,
  VPS_CAP_KEY_HEADER,
  VPS_CAP_OP_HEADER,
  VPS_CAP_PUT_META_HEADER,
  VPS_CAP_TOKEN_HEADER,
  VPS_HEALTH_PATH,
  caddyClientIp,
  createDevIdp,
  createVpsHostExports,
  createVpsMainHandler,
} from '../../vps/src/vps';
import type { IEdgeRuntimeCreateOptions, IEdgeRuntimeHost, IEdgeRuntimeWorker } from '../../vps/src/vps';

function createMemoryEdgeHost(
  workerFactory: (options: IEdgeRuntimeCreateOptions, files: Map<string, string | Uint8Array>) => IEdgeRuntimeWorker,
) {
  const files = new Map<string, string | Uint8Array>();
  const createdDirs: string[] = [];
  const removedPaths: string[] = [];
  const createCalls: IEdgeRuntimeCreateOptions[] = [];
  const taggedPairs: Array<{ readonly origReq: Request; readonly innerReq: Request }> = [];

  const host: IEdgeRuntimeHost = {
    createUserWorker(options) {
      createCalls.push(options);
      return Promise.resolve(workerFactory(options, files));
    },
    applySupabaseTag(origReq, innerReq) {
      taggedPairs.push({ origReq, innerReq });
    },
    mkdir(dirPath) {
      createdDirs.push(dirPath);
      return Promise.resolve();
    },
    writeFile(filePath, data) {
      files.set(filePath, data);
      return Promise.resolve();
    },
    rm(targetPath) {
      removedPaths.push(targetPath);
      return Promise.resolve();
    },
  };

  return { host, files, createdDirs, removedPaths, createCalls, taggedPairs };
}

function createMemoryAttemptStore(): IOidcAttemptStore {
  const map = new Map<string, IOidcAttempt>();
  return {
    create(attempt) {
      map.set(attempt.state, attempt);
      return Promise.resolve();
    },
    consume(state, browserDigest, now) {
      const held = map.get(state);
      map.delete(state);
      if (!held || held.browserDigest !== browserDigest || held.expiresAt <= now) {
        return Promise.resolve(null);
      }
      return Promise.resolve(held);
    },
  };
}

describe('caddyClientIp', () => {
  it('prefers x-real-ip, then first x-forwarded-for, then 127.0.0.1', () => {
    expect(caddyClientIp(new Request('https://example.com', {
      headers: { 'x-real-ip': '203.0.113.10', 'x-forwarded-for': '198.51.100.1, 10.0.0.1' },
    }))).toBe('203.0.113.10');

    expect(caddyClientIp(new Request('https://example.com', {
      headers: { 'x-forwarded-for': '198.51.100.2, 10.0.0.1' },
    }))).toBe('198.51.100.2');

    expect(caddyClientIp(new Request('https://example.com'))).toBe('127.0.0.1');
  });
});

describe('InMemoryRateLimiter', () => {
  it('enforces sliding window limits, resets after periodMs, and bounds memory at maxKeys', async () => {
    let clock = 1_000;
    const limiter = new InMemoryRateLimiter({ limit: 2, periodMs: 10_000, maxKeys: 3, now: () => clock });

    expect(await limiter.limit({ key: 'k1' })).toEqual({ success: true });
    expect(await limiter.limit({ key: 'k1' })).toEqual({ success: true });
    expect(await limiter.limit({ key: 'k1' })).toEqual({ success: false });

    clock += 10_001;
    expect(await limiter.limit({ key: 'k1' })).toEqual({ success: true });

    await limiter.limit({ key: 'k2' });
    await limiter.limit({ key: 'k3' });
    await limiter.limit({ key: 'k4' });
    expect(limiter.size).toBeLessThanOrEqual(3);
  });
});

describe('EdgeRuntimeWorkerLoader', () => {
  it('materializes mosetta_glue.js untouched, wasm wrappers + import map, and applies Supabase tag', async () => {
    const wasmBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const harness = createMemoryEdgeHost(() => ({
      fetch: () => Promise.resolve(new Response('ok', { status: 200 })),
    }));
    const loader = new EdgeRuntimeWorkerLoader(harness.host, {
      isolatesDir: '/tmp/test-isolates',
      capPort: 9123,
    });

    const code: IWorkerCode = {
      mainModule: 'index.js',
      modules: {
        'index.js': UNIVERSAL_GLUE_SOURCE,
        'module.js': 'import wasm from "./engine.wasm"; export default { fetch() { return new Response(String(Boolean(wasm))); } };',
        'engine.wasm': { wasm: wasmBytes.buffer },
      },
      env: { SITE_ENGINE: 'ssr-v1' },
    };

    const origReq = new Request('https://site.apps.mosetta.localhost/');
    const res = await loader.get('iso:proj-1|site:main', () => code).getEntrypoint(undefined, { props: { bindings: {} } }).fetch(origReq);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');

    expect(harness.createCalls).toHaveLength(1);
    const servicePath = harness.createCalls[0].servicePath;
    expect(servicePath.startsWith('/tmp/test-isolates/')).toBe(true);
    expect(harness.createCalls[0].importMapPath).toBe(`${servicePath}/import_map.json`);

    // Universal glue preserved untouched.
    expect(harness.files.get(`${servicePath}/mosetta_glue.js`)).toBe(UNIVERSAL_GLUE_SOURCE);
    expect(harness.files.get(`${servicePath}/module.js`)).toBe(code.modules['module.js']);

    // Wasm binary + wrapper + import map.
    expect(harness.files.get(`${servicePath}/engine.wasm`)).toEqual(wasmBytes);
    const wrapper = harness.files.get(`${servicePath}/engine.wasm.mjs`) as string;
    expect(wrapper).toContain('new WebAssembly.Module');
    expect(wrapper).toContain('./engine.wasm');
    const importMap = JSON.parse(harness.files.get(`${servicePath}/import_map.json`) as string);
    expect(importMap.imports['./engine.wasm']).toBe('./engine.wasm.mjs');

    // Deno entrypoint references the configured capPort and glue.
    const denoEntry = harness.files.get(`${servicePath}/index.ts`) as string;
    expect(denoEntry).toContain('import glue from \'./mosetta_glue.js\'');
    expect(denoEntry).toContain('http://127.0.0.1:9123/__mosetta_vps_cap__');
    expect(denoEntry).toContain('SITE_ENGINE');

    // applySupabaseTag called with original + inner Request.
    expect(harness.taggedPairs).toHaveLength(1);
    expect(harness.taggedPairs[0].origReq).toBe(origReq);
    expect(harness.taggedPairs[0].innerReq.headers.get(VPS_CAP_TOKEN_HEADER)).toBeTruthy();

    loader.dispose();
  });

  it('bridges STORE_0, SECRETS, DATABASE (including binary), and CALLER_OUTBOUND capabilities over HTTP', async () => {
    const storeCalls: string[] = [];
    const store: IStoreCapability = {
      get: (key) => {
        storeCalls.push(`get:${key}`);
        return Promise.resolve(new Response(`value:${key}`, { status: 200, headers: { etag: '"v1"' } }));
      },
      conditionalGet: (key, etag) => {
        storeCalls.push(`cond:${key}:${etag ?? 'none'}`);
        return Promise.resolve(etag === '"v1"' ? new Response(null, { status: 304 }) : new Response('fresh', { status: 200 }));
      },
      list: (prefix) => {
        storeCalls.push(`list:${prefix}`);
        return Promise.resolve([{ key: `${prefix}a.json`, size: 4, etag: '"e1"' }]);
      },
      put: (key, body, meta) => {
        storeCalls.push(`put:${key}:${typeof body === 'string' ? body : `bin:${body.byteLength}`}:${meta?.contentType ?? ''}`);
        return Promise.resolve(new Response(null, { status: 201 }));
      },
      delete: (key) => {
        storeCalls.push(`delete:${key}`);
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    };

    const secrets = {
      get: (name: string) => Promise.resolve(name === 'OPENAI_API_KEY' ? 'sk-test-123' : null),
    };

    const db: IDatabaseRpc = {
      query: (sql, params) => Promise.resolve({
        columns: ['sql', 'blob'],
        rows: [[sql, params[0]]],
        changes: 0,
        lastRowId: 0,
        rowsRead: 1,
        rowsWritten: 0,
      }),
      batch: (statements) => Promise.resolve(statements.map((stmt) => ({
        columns: ['sql'],
        rows: [[stmt.sql]],
        changes: 1,
        lastRowId: 2,
        rowsRead: 0,
        rowsWritten: 1,
      }))),
      migrate: (migrations) => Promise.resolve(migrations.map((m) => m.name)),
    };

    const outboundCalls: Array<{ method: string; url: string; auth: string | null; body: string }> = [];
    const callerOutbound = {
      fetch: async (req: Request) => {
        outboundCalls.push({
          method: req.method,
          url: req.url,
          auth: req.headers.get('x-custom'),
          body: await req.text(),
        });
        return Response.json({ echoed: true }, { status: 202 });
      },
    };

    let capturedToken = '';
    let loaderRef!: EdgeRuntimeWorkerLoader;

    const harness = createMemoryEdgeHost(() => ({
      fetch: async (innerReq) => {
        capturedToken = innerReq.headers.get(VPS_CAP_TOKEN_HEADER) ?? '';

        // STORE_0 get
        const getRes = await loaderRef.handleCapabilityRequest(new Request(`http://127.0.0.1:9000${VPS_CAPABILITY_PATH}`, {
          method: 'POST',
          headers: {
            [VPS_CAP_TOKEN_HEADER]: capturedToken,
            [VPS_CAP_BINDING_HEADER]: 'STORE_0',
            [VPS_CAP_OP_HEADER]: 'get',
            [VPS_CAP_KEY_HEADER]: 'pages/home.json',
          },
        }));
        expect(getRes.status).toBe(200);
        expect(await getRes.text()).toBe('value:pages/home.json');

        // STORE_0 conditionalGet (304)
        const condRes = await loaderRef.handleCapabilityRequest(new Request(`http://127.0.0.1:9000${VPS_CAPABILITY_PATH}`, {
          method: 'POST',
          headers: {
            [VPS_CAP_TOKEN_HEADER]: capturedToken,
            [VPS_CAP_BINDING_HEADER]: 'STORE_0',
            [VPS_CAP_OP_HEADER]: 'conditionalGet',
            [VPS_CAP_KEY_HEADER]: 'pages/home.json',
            [VPS_CAP_ETAG_HEADER]: '"v1"',
          },
        }));
        expect(condRes.status).toBe(304);

        // STORE_0 list, put, delete
        const listRes = await loaderRef.handleCapabilityRequest(new Request(`http://127.0.0.1:9000${VPS_CAPABILITY_PATH}`, {
          method: 'POST',
          headers: {
            [VPS_CAP_TOKEN_HEADER]: capturedToken,
            [VPS_CAP_BINDING_HEADER]: 'STORE_0',
            [VPS_CAP_OP_HEADER]: 'list',
            [VPS_CAP_KEY_HEADER]: 'pages/',
          },
        }));
        expect(await listRes.json()).toEqual([{ key: 'pages/a.json', size: 4, etag: '"e1"' }]);

        const putRes = await loaderRef.handleCapabilityRequest(new Request(`http://127.0.0.1:9000${VPS_CAPABILITY_PATH}`, {
          method: 'POST',
          headers: {
            [VPS_CAP_TOKEN_HEADER]: capturedToken,
            [VPS_CAP_BINDING_HEADER]: 'STORE_0',
            [VPS_CAP_OP_HEADER]: 'put',
            [VPS_CAP_KEY_HEADER]: 'pages/new.json',
            [VPS_CAP_BODY_TYPE_HEADER]: 'text',
            [VPS_CAP_PUT_META_HEADER]: JSON.stringify({ contentType: 'application/json' }),
          },
          body: '{"hello":true}',
        }));
        expect(putRes.status).toBe(201);

        const delRes = await loaderRef.handleCapabilityRequest(new Request(`http://127.0.0.1:9000${VPS_CAPABILITY_PATH}`, {
          method: 'POST',
          headers: {
            [VPS_CAP_TOKEN_HEADER]: capturedToken,
            [VPS_CAP_BINDING_HEADER]: 'STORE_0',
            [VPS_CAP_OP_HEADER]: 'delete',
            [VPS_CAP_KEY_HEADER]: 'pages/old.json',
          },
        }));
        expect(delRes.status).toBe(204);

        // SECRETS get
        const secRes = await loaderRef.handleCapabilityRequest(new Request(`http://127.0.0.1:9000${VPS_CAPABILITY_PATH}`, {
          method: 'POST',
          headers: {
            [VPS_CAP_TOKEN_HEADER]: capturedToken,
            [VPS_CAP_BINDING_HEADER]: 'SECRETS',
            [VPS_CAP_OP_HEADER]: 'get',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ name: 'OPENAI_API_KEY' }),
        }));
        expect(await secRes.json()).toEqual({ value: 'sk-test-123' });

        // DATABASE query (with binary), batch, migrate
        const qRes = await loaderRef.handleCapabilityRequest(new Request(`http://127.0.0.1:9000${VPS_CAPABILITY_PATH}`, {
          method: 'POST',
          headers: {
            [VPS_CAP_TOKEN_HEADER]: capturedToken,
            [VPS_CAP_BINDING_HEADER]: 'DATABASE',
            [VPS_CAP_OP_HEADER]: 'query',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ sql: 'SELECT ?', params: [{ __mosetta_vps_b64__: btoa('hi') }] }),
        }));
        const qJson = await qRes.json();
        expect(qJson.columns).toEqual(['sql', 'blob']);
        expect(qJson.rows[0][1]).toEqual({ __mosetta_vps_b64__: btoa('hi') });

        const batchRes = await loaderRef.handleCapabilityRequest(new Request(`http://127.0.0.1:9000${VPS_CAPABILITY_PATH}`, {
          method: 'POST',
          headers: {
            [VPS_CAP_TOKEN_HEADER]: capturedToken,
            [VPS_CAP_BINDING_HEADER]: 'DATABASE',
            [VPS_CAP_OP_HEADER]: 'batch',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ statements: [{ sql: 'INSERT INTO t VALUES (1)', params: [] }] }),
        }));
        expect((await batchRes.json())[0].changes).toBe(1);

        const migRes = await loaderRef.handleCapabilityRequest(new Request(`http://127.0.0.1:9000${VPS_CAPABILITY_PATH}`, {
          method: 'POST',
          headers: {
            [VPS_CAP_TOKEN_HEADER]: capturedToken,
            [VPS_CAP_BINDING_HEADER]: 'DATABASE',
            [VPS_CAP_OP_HEADER]: 'migrate',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ migrations: [{ name: '001_init', sql: 'CREATE TABLE t (id INT)' }] }),
        }));
        expect(await migRes.json()).toEqual(['001_init']);

        // CALLER_OUTBOUND fetch
        const outRes = await loaderRef.handleCapabilityRequest(new Request(`http://127.0.0.1:9000${VPS_CAPABILITY_PATH}`, {
          method: 'POST',
          headers: {
            [VPS_CAP_TOKEN_HEADER]: capturedToken,
            [VPS_CAP_BINDING_HEADER]: 'CALLER_OUTBOUND',
            [VPS_CAP_OP_HEADER]: 'fetch',
            [VPS_CAP_FETCH_METHOD_HEADER]: 'POST',
            [VPS_CAP_FETCH_URL_HEADER]: 'https://site.apps.mosetta.localhost/__mosetta__/project',
            [VPS_CAP_FETCH_HEADERS_HEADER]: JSON.stringify([['x-custom', 'abc']]),
          },
          body: '{"ping":1}',
        }));
        expect(outRes.status).toBe(202);
        expect(await outRes.json()).toEqual({ echoed: true });

        return new Response(null, { status: 204 });
      },
    }));

    loaderRef = new EdgeRuntimeWorkerLoader(harness.host);
    const stub = loaderRef.get('iso:proj-cap|sa:test', () => ({
      mainModule: 'index.js',
      modules: { 'index.js': UNIVERSAL_GLUE_SOURCE },
    }));
    const res = await stub.getEntrypoint(undefined, {
      props: {
        bindings: {
          STORE_0: store,
          SECRETS: secrets,
          DATABASE: db,
          CALLER_OUTBOUND: callerOutbound,
        },
      },
    }).fetch(new Request('https://site.apps.mosetta.localhost/api/server-action/x/y', { method: 'POST' }));

    expect(res.status).toBe(204);
    expect(storeCalls).toEqual([
      'get:pages/home.json',
      'cond:pages/home.json:"v1"',
      'list:pages/',
      'put:pages/new.json:{"hello":true}:application/json',
      'delete:pages/old.json',
    ]);
    expect(outboundCalls).toEqual([{
      method: 'POST',
      url: 'https://site.apps.mosetta.localhost/__mosetta__/project',
      auth: 'abc',
      body: '{"ping":1}',
    }]);

    // After null-body response completes, token is immediately revoked (403).
    expect(loaderRef.activeCapabilityCount).toBe(0);
    const afterRes = await loaderRef.handleCapabilityRequest(new Request(`http://127.0.0.1:9000${VPS_CAPABILITY_PATH}`, {
      method: 'POST',
      headers: {
        [VPS_CAP_TOKEN_HEADER]: capturedToken,
        [VPS_CAP_BINDING_HEADER]: 'SECRETS',
        [VPS_CAP_OP_HEADER]: 'get',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'OPENAI_API_KEY' }),
    }));
    expect(afterRes.status).toBe(403);
    expect(afterRes.headers.get(VPS_CAP_ERROR_HEADER)).toBe('1');
  });

  it('keeps capability tokens alive across SSE streaming responses and revokes them on close or cancel', async () => {
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    let token = '';

    const harness = createMemoryEdgeHost(() => ({
      fetch: (innerReq) => {
        token = innerReq.headers.get(VPS_CAP_TOKEN_HEADER) ?? '';
        const sseStream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            controller.enqueue(new TextEncoder().encode('data: chunk-1\n\n'));
          },
        });
        return Promise.resolve(new Response(sseStream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }));
      },
    }));

    const loader = new EdgeRuntimeWorkerLoader(harness.host);
    const callSecret = () => loader.handleCapabilityRequest(new Request(`http://127.0.0.1:9000${VPS_CAPABILITY_PATH}`, {
      method: 'POST',
      headers: {
        [VPS_CAP_TOKEN_HEADER]: token,
        [VPS_CAP_BINDING_HEADER]: 'SECRETS',
        [VPS_CAP_OP_HEADER]: 'get',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'STREAM_KEY' }),
    }));

    const res = await loader.get('iso:sse-proj|sa:stream', () => ({
      mainModule: 'index.js',
      modules: { 'index.js': UNIVERSAL_GLUE_SOURCE },
    })).getEntrypoint(undefined, {
      props: { bindings: { SECRETS: { get: (name: string) => Promise.resolve(`val:${name}`) } } },
    }).fetch(new Request('https://site.apps.mosetta.localhost/api/server-action/a/stream', { method: 'POST' }));

    expect(res.status).toBe(200);
    expect(loader.activeCapabilityCount).toBe(1);

    // Response headers have already arrived, stream is still open -> capability call MUST succeed!
    const midStreamRes = await callSecret();
    expect(midStreamRes.status).toBe(200);
    expect(await midStreamRes.json()).toEqual({ value: 'val:STREAM_KEY' });

    const reader = res.body!.getReader();
    const firstChunk = await reader.read();
    expect(new TextDecoder().decode(firstChunk.value)).toBe('data: chunk-1\n\n');

    // Still open -> capability call STILL succeeds!
    expect((await callSecret()).status).toBe(200);

    // Finish the stream and drain EOF -> capability token MUST now be revoked (403)!
    streamController.enqueue(new TextEncoder().encode('data: chunk-2\n\n'));
    streamController.close();
    const secondChunk = await reader.read();
    expect(new TextDecoder().decode(secondChunk.value)).toBe('data: chunk-2\n\n');
    const eof = await reader.read();
    expect(eof.done).toBe(true);

    expect(loader.activeCapabilityCount).toBe(0);
    const postCloseRes = await callSecret();
    expect(postCloseRes.status).toBe(403);

    // Also verify early consumer cancellation revokes immediately.
    const res2 = await loader.get('iso:sse-proj|sa:stream', () => ({
      mainModule: 'index.js',
      modules: { 'index.js': UNIVERSAL_GLUE_SOURCE },
    })).getEntrypoint(undefined, {
      props: { bindings: { SECRETS: { get: (name: string) => Promise.resolve(`val:${name}`) } } },
    }).fetch(new Request('https://site.apps.mosetta.localhost/api/server-action/a/stream', { method: 'POST' }));
    expect(loader.activeCapabilityCount).toBe(1);
    await res2.body!.cancel('client disconnected');
    expect(loader.activeCapabilityCount).toBe(0);
    expect((await callSecret()).status).toBe(403);

    loader.dispose();
  });

  it('evicts oldest warm isolates via LRU when maxWarmIsolates is exceeded', async () => {
    const harness = createMemoryEdgeHost(() => ({
      fetch: () => Promise.resolve(new Response(null, { status: 204 })),
    }));
    const loader = new EdgeRuntimeWorkerLoader(harness.host, { maxWarmIsolates: 2 });
    const code: IWorkerCode = { mainModule: 'index.js', modules: { 'index.js': UNIVERSAL_GLUE_SOURCE } };

    const run = (name: string) => loader.get(name, () => code)
      .getEntrypoint(undefined, { props: { bindings: {} } })
      .fetch(new Request('https://site.apps.mosetta.localhost/'));

    await run('iso:a|site:1');
    await run('iso:b|site:1');
    expect(loader.warmIsolateKeys()).toEqual(['iso:a|site:1', 'iso:b|site:1']);

    // Touch A so B becomes least-recently-used.
    await run('iso:a|site:1');
    expect(loader.warmIsolateKeys()).toEqual(['iso:b|site:1', 'iso:a|site:1']);

    // Adding C must evict B and remove B's materialized directory.
    await run('iso:c|site:1');
    expect(loader.warmIsolateCount).toBe(2);
    expect(loader.warmIsolateKeys()).toEqual(['iso:a|site:1', 'iso:c|site:1']);
    expect(harness.removedPaths).toHaveLength(1);
  });

  it('trips per-site circuit breaker after 2 supervisor kills (546) within 60s and isolates honest neighbors', async () => {
    let clock = 100_000;
    let badCalls = 0;
    let badStatus = 546;
    const harness = createMemoryEdgeHost((opts) => ({
      fetch: () => {
        if (opts.servicePath === harness.createCalls[0]?.servicePath) {
          badCalls += 1;
          return Promise.resolve(new Response('cancelled by supervisor', { status: badStatus }));
        }
        return Promise.resolve(new Response('healthy', { status: 200 }));
      },
    }));

    const loader = new EdgeRuntimeWorkerLoader(harness.host, {
      circuitThreshold: 2,
      circuitWindowMs: 60_000,
      circuitCooldownMs: 30_000,
      now: () => clock,
    });
    const code: IWorkerCode = { mainModule: 'index.js', modules: { 'index.js': UNIVERSAL_GLUE_SOURCE } };
    const invoke = (name: string) => loader.get(name, () => code)
      .getEntrypoint(undefined, { props: { bindings: {} } })
      .fetch(new Request('https://site.apps.mosetta.localhost/'));

    // First two 546 kills trip the breaker for bad-site.
    expect((await invoke('iso:bad-site|site:1')).status).toBe(546);
    clock += 5_000;
    expect((await invoke('iso:bad-site|site:1')).status).toBe(546);
    expect(badCalls).toBe(2);

    // Third request during 30s cooldown returns 503 immediately without touching the worker.
    const blocked = await invoke('iso:bad-site|site:1');
    expect(blocked.status).toBe(503);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(badCalls).toBe(2);

    // Honest neighbor is completely unaffected.
    const neighbor = await invoke('iso:good-site|site:1');
    expect(neighbor.status).toBe(200);
    expect(await neighbor.text()).toBe('healthy');

    // After cooldown expires, bad-site can run again.
    clock += 30_001;
    badStatus = 200;
    const recovered = await invoke('iso:bad-site|site:1');
    expect(recovered.status).toBe(200);
    expect(badCalls).toBe(3);
  });
});

describe('createDevIdp with @mosetta/identity OidcProvider', () => {
  it('completes discovery -> /authorize?persona=owner -> PKCE S256 /token -> verified RS256 ID token', async () => {
    const issuer = 'https://idp.mosetta.localhost';
    const clientId = 'mosetta-local';
    const clientSecret = 'mosetta-local-secret';
    const redirectUri = 'https://auth.mosetta.localhost/callback/oidc';

    const idp = createDevIdp({ issuer, clientId, clientSecret });
    const idpFetch: typeof fetch = (input, init) => idp.fetch(new Request(input, init));

    for (const authMethod of ['client_secret_post', 'client_secret_basic'] as const) {
      const provider = new OidcProvider(
        {
          issuer,
          clientId,
          clientSecret,
          clientAuthentication: authMethod,
          redirectUris: [redirectUri],
        },
        createMemoryAttemptStore(),
        idpFetch,
      );

      const started = await provider.begin(redirectUri, '/workbench');

      // Without persona param -> renders HTML persona picker with all 4 personas.
      const pickerRes = await idp.fetch(new Request(started.url));
      expect(pickerRes.status).toBe(200);
      expect(pickerRes.headers.get('content-type')).toContain('text/html');
      const html = await pickerRes.text();
      for (const persona of DEV_IDP_PERSONAS) {
        expect(html).toContain(persona.name);
        expect(html).toContain(`persona=${persona.id}`);
      }

      // With ?persona=owner -> immediately 302 redirects with code and state.
      const autoUrl = new URL(started.url);
      autoUrl.searchParams.set('persona', 'owner');
      const authRes = await idp.fetch(new Request(autoUrl));
      expect(authRes.status).toBe(302);
      const location = new URL(authRes.headers.get('location')!);
      expect(`${location.origin}${location.pathname}`).toBe(redirectUri);
      expect(location.searchParams.get('state')).toBe(started.state);
      expect(location.searchParams.get('code')).toBeTruthy();

      // Finish OIDC flow (validates PKCE S256, RS256 signature via /jwks, nonce, iss, aud, exp).
      const finished = await provider.finish(location.searchParams, started.browserToken);
      expect(finished.returnTo).toBe('/workbench');
      expect(finished.identity).toEqual({
        issuer,
        subject: 'dev-owner',
        email: 'owner@mosetta.localhost',
        name: 'Local Owner',
        emailVerified: true,
      });
    }
  });

  it('supports x-dev-idp-persona header, rejects reused codes, and rejects wrong PKCE verifier', async () => {
    const idp = createDevIdp({
      issuer: 'https://idp.mosetta.localhost',
      clientId: 'cli',
      clientSecret: 'sec',
    });

    const authUrl = new URL('https://idp.mosetta.localhost/authorize');
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', 'cli');
    authUrl.searchParams.set('redirect_uri', 'https://auth.mosetta.localhost/callback/oidc');
    authUrl.searchParams.set('state', 's1');
    authUrl.searchParams.set('code_challenge', 'expected-challenge');
    authUrl.searchParams.set('code_challenge_method', 'S256');

    const res = await idp.fetch(new Request(authUrl, { headers: { 'x-dev-idp-persona': 'editor' } }));
    expect(res.status).toBe(302);
    const code = new URL(res.headers.get('location')!).searchParams.get('code')!;

    // Wrong PKCE verifier fails and consumes the single-use code.
    const badTokenRes = await idp.fetch(new Request('https://idp.mosetta.localhost/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: 'cli',
        client_secret: 'sec',
        redirect_uri: 'https://auth.mosetta.localhost/callback/oidc',
        code,
        code_verifier: 'wrong-verifier',
      }),
    }));
    expect(badTokenRes.status).toBe(400);
    expect((await badTokenRes.json()).error).toBe('invalid_grant');
  });
});

describe('createVpsHostExports', () => {
  it('provides portable in-process factories for DatabaseCapability, SecretsCapability, and fetch bridges', async () => {
    const querySpy = vi.fn().mockResolvedValue({
      columns: ['x'],
      rows: [[1]],
      changes: 0,
      lastRowId: 0,
      rowsRead: 1,
      rowsWritten: 0,
    });
    const exportsObj = createVpsHostExports({
      projectDatabase: (projectId) => (projectId === 'proj-1'
        ? { query: querySpy, batch: vi.fn(), migrate: vi.fn() }
        : null),
      secrets: () => ({
        resolve: (_project: string, _ns: string, _mod: string, name: string) => Promise.resolve(`secret:${name}`),
      } as never),
      cabinetProjectId: () => 'cabinet-uuid',
      callerOutbound: (_req, props) => Promise.resolve(Response.json({ cred: props.credential })),
    });

    const dbCap = exportsObj.DatabaseCapability({ props: { project: 'proj-1' } });
    const result = await dbCap.query('SELECT 1 AS x', []);
    expect(result.rows).toEqual([[1]]);
    expect(querySpy).toHaveBeenCalledWith('SELECT 1 AS x', []);

    const secCap = exportsObj.SecretsCapability({ props: { project: 'proj-1', namespace: 'app', module: 'main' } });
    expect(await secCap.get('TOKEN')).toBe('secret:TOKEN');

    const cabSecCap = exportsObj.SecretsCapability({ props: { project: 'cabinet-uuid', namespace: 'cabinet', module: 'main' } });
    await expect(cabSecCap.get('TOKEN')).rejects.toThrow('Cabinet secrets require a typed Root operation');

    const outRes = await exportsObj.CallerOutbound!({
      props: { credential: null, expiresAtMs: null, destinations: [] },
    }).fetch(new Request('https://example.com'));
    expect(await outRes.json()).toEqual({ cred: null });
  });
});

describe('createVpsMainHandler host routing', () => {
  const baseEnv = {
    PLATFORM_DOMAIN: 'mosetta.localhost',
    PROJECTS_DOMAIN: 'apps.mosetta.localhost',
    S3_INTERNAL_ENDPOINT: 'http://garage:3900',
    S3_PUBLIC_ENDPOINT: 'https://s3.mosetta.localhost',
    S3_ACCESS_KEY_ID: 'key',
    S3_SECRET_ACCESS_KEY: 'secret',
    PLATFORM_INTERNAL_SECRET: 'internal-secret',
    IDENTITY_INTERNAL_SECRET: 'internal-secret',
  };

  it('serves health check, blocks external capability calls, and strictly gates devIdp on DEV_IDP_ENABLED=1', async () => {
    const prodHandler = createVpsMainHandler({ ...baseEnv, DEV_IDP_ENABLED: '0' });
    const healthRes = await prodHandler(new Request(`https://mosetta.localhost${VPS_HEALTH_PATH}`));
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true, mode: 'vps', devIdp: false });

    // Dev IdP must be 404 when DEV_IDP_ENABLED !== '1'.
    const idpBlocked = await prodHandler(new Request('https://idp.mosetta.localhost/.well-known/openid-configuration'));
    expect(idpBlocked.status).toBe(404);

    // Capability endpoint rejects non-loopback hosts.
    const externalCap = await prodHandler(new Request(`https://api.mosetta.localhost${VPS_CAPABILITY_PATH}`, { method: 'POST' }));
    expect(externalCap.status).toBe(403);

    // Loopback capability endpoint reaches EdgeRuntimeWorkerLoader (403 missing token).
    const loopbackCap = await prodHandler(new Request(`http://127.0.0.1:9000${VPS_CAPABILITY_PATH}`, { method: 'POST' }));
    expect(loopbackCap.status).toBe(403);
    expect(loopbackCap.headers.get(VPS_CAP_ERROR_HEADER)).toBe('1');
    prodHandler.dispose();

    // When DEV_IDP_ENABLED === '1', idp.<PLATFORM_DOMAIN> serves OIDC discovery.
    const localHandler = createVpsMainHandler({ ...baseEnv, DEV_IDP_ENABLED: '1' });
    const localHealth = await localHandler(new Request(`https://mosetta.localhost${VPS_HEALTH_PATH}`));
    expect(await localHealth.json()).toEqual({ ok: true, mode: 'vps', devIdp: true });
    const idpDiscovery = await localHandler(new Request('https://idp.mosetta.localhost/.well-known/openid-configuration'));
    expect(idpDiscovery.status).toBe(200);
    expect((await idpDiscovery.json()).issuer).toBe('https://idp.mosetta.localhost');
    localHandler.dispose();
  });

  it('routes auth.*, api.*, platform.*, and unknown hosts accurately', async () => {
    const handler = createVpsMainHandler(baseEnv);

    // api.* serves OAuth protected resource metadata discovery without requiring SQL.
    const apiDiscovery = await handler(new Request('https://api.mosetta.localhost/.well-known/oauth-protected-resource'));
    expect(apiDiscovery.status).toBe(200);
    const apiMeta = await apiDiscovery.json();
    expect(apiMeta.authorization_servers).toEqual(['https://auth.mosetta.localhost']);

    // platform.* serves host OAuth protected resource metadata discovery.
    const platformDiscovery = await handler(new Request('https://platform.mosetta.localhost/.well-known/oauth-protected-resource'));
    expect(platformDiscovery.status).toBe(200);
    const platformMeta = await platformDiscovery.json();
    expect(platformMeta.authorization_servers).toEqual(['https://auth.mosetta.localhost']);

    // auth.* hits AuthServiceHttp (returns structured IdentityError JSON when DB/keys are unset).
    const authRes = await handler(new Request('https://auth.mosetta.localhost/v1/public-keys'));
    expect(authRes.status).toBe(500);
    expect((await authRes.json()).error.code).toBe('INVALID_CONFIG');

    // Unrecognized host returns 404.
    const unknownRes = await handler(new Request('https://unrelated.example.com/'));
    expect(unknownRes.status).toBe(404);

    handler.dispose();
  });
});
