import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UNIVERSAL_GLUE_SOURCE } from '../../router/src/core/universalGlue';
import type { IDatabaseRpc } from '../../server-action/src/server/database';
import type { IWorkerCode } from '../../server/src/types';
import type { IStoreCapability } from '../../stores/src/capability';
import { NodeWorkerLoader } from '../../dev-runtime/src/isolateLoader';
import {
  DEFAULT_INTERSECTION_LIMITS,
  formatLimitDiagnostic,
  IntersectionLimitError,
  isAllowedBuiltinImport,
  isBlockedInternalUrl,
  isDisallowedExternalImport,
} from '../../dev-runtime/src/limits';
import type { TIntersectionLimitCode } from '../../dev-runtime/src/limits';

// Minimal valid WebAssembly module exporting `add(a: i32, b: i32) -> i32`.
const ADD_WASM_BYTES = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
  0x03, 0x02, 0x01, 0x00,
  0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00,
  0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
]);

function wasmCopy(): ArrayBuffer {
  return ADD_WASM_BYTES.slice().buffer;
}

async function expectLimitError(
  promise: Promise<unknown>,
  expectedCode: IntersectionLimitError['code'],
): Promise<IntersectionLimitError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(IntersectionLimitError);
    const limitError = error as IntersectionLimitError;
    expect(limitError.code).toBe(expectedCode);
    return limitError;
  }
  throw new Error(`Expected IntersectionLimitError(${expectedCode}) but promise resolved`);
}

async function startLocalServer(
  handler: http.RequestListener,
): Promise<{ readonly origin: string; readonly close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    }),
  };
}

describe('limits helpers (CF ∩ VPS intersection)', () => {
  const allowedSet = new Set(DEFAULT_INTERSECTION_LIMITS.allowedNodeBuiltins);

  it('classifies allowed node:* builtins vs disallowed external imports', () => {
    expect(isAllowedBuiltinImport('node:crypto', allowedSet)).toBe(true);
    expect(isAllowedBuiltinImport('node:buffer', allowedSet)).toBe(true);
    expect(isAllowedBuiltinImport('node:path', allowedSet)).toBe(true);
    expect(isAllowedBuiltinImport('node:fs', allowedSet)).toBe(false);
    expect(isAllowedBuiltinImport('fs', allowedSet)).toBe(false);

    expect(isDisallowedExternalImport('./sibling.js', allowedSet)).toBe(false);
    expect(isDisallowedExternalImport('../shared.js', allowedSet)).toBe(false);
    expect(isDisallowedExternalImport('node:crypto', allowedSet)).toBe(false);
    expect(isDisallowedExternalImport('node:fs', allowedSet)).toBe(true);
    expect(isDisallowedExternalImport('node:fs/promises', allowedSet)).toBe(true);
    expect(isDisallowedExternalImport('node:os', allowedSet)).toBe(true);
    expect(isDisallowedExternalImport('node:child_process', allowedSet)).toBe(true);
    expect(isDisallowedExternalImport('node:sqlite', allowedSet)).toBe(true);
    expect(isDisallowedExternalImport('cloudflare:workers', allowedSet)).toBe(true);
    expect(isDisallowedExternalImport('deno:std', allowedSet)).toBe(true);
    expect(isDisallowedExternalImport('bun:sqlite', allowedSet)).toBe(true);
    expect(isDisallowedExternalImport('fs', allowedSet)).toBe(true);
    expect(isDisallowedExternalImport('fs/promises', allowedSet)).toBe(true);
    expect(isDisallowedExternalImport('child_process', allowedSet)).toBe(true);
    expect(isDisallowedExternalImport('sqlite', allowedSet)).toBe(true);
  });

  it('blocks SSRF targets unless explicitly allowed by origin', () => {
    expect(isBlockedInternalUrl('http://127.0.0.1:9999/api')).toBe(true);
    expect(isBlockedInternalUrl('http://localhost:3000/test')).toBe(true);
    expect(isBlockedInternalUrl('http://169.254.169.254/latest/meta-data')).toBe(true);
    expect(isBlockedInternalUrl('http://10.0.0.1/internal')).toBe(true);
    expect(isBlockedInternalUrl('http://172.16.0.5/internal')).toBe(true);
    expect(isBlockedInternalUrl('http://192.168.1.1/router')).toBe(true);
    expect(isBlockedInternalUrl('http://[::1]:8080/')).toBe(true);
    expect(isBlockedInternalUrl('http://sqld:8080/')).toBe(true);
    expect(isBlockedInternalUrl('http://service.internal/')).toBe(true);
    expect(isBlockedInternalUrl('file:///etc/passwd')).toBe(true);
    expect(isBlockedInternalUrl('https://api.example.com/v1')).toBe(false);

    const allowed = new Set(['http://127.0.0.1:4321']);
    expect(isBlockedInternalUrl('http://127.0.0.1:4321/api', allowed)).toBe(false);
    expect(isBlockedInternalUrl('http://127.0.0.1:9999/api', allowed)).toBe(true);
  });

  it('formats actionable diagnostics for all 8 TIntersectionLimitCode values', () => {
    const expectedGuidance: Record<TIntersectionLimitCode, string> = {
      DISALLOWED_IMPORT: 'node:crypto',
      DISALLOWED_PROCESS_ENV: 'SECRETS_TOKEN',
      DISALLOWED_RUNTIME_WASM: 'precompiled .wasm',
      CPU_LIMIT_EXCEEDED: '50 ms CPU budget',
      WALL_TIMEOUT: 'AbortSignal.timeout',
      SUBREQUEST_LIMIT_EXCEEDED: '50 outbound fetch()',
      MEMORY_LIMIT_EXCEEDED: '128 MB heap limit',
      BLOCKED_INTERNAL_FETCH: '169.254.169.254',
    };

    for (const [code, snippet] of Object.entries(expectedGuidance) as [TIntersectionLimitCode, string][]) {
      const err = new IntersectionLimitError(code, `Synthetic violation for ${code}`);
      const withIsolate = formatLimitDiagnostic(err, 'sa:demo');
      const lines = withIsolate.split('\n');
      expect(lines[0]).toBe(`CF ∩ VPS runtime limit violation [${code}] (sa:demo)`);
      expect(lines[1]).toBe(`Synthetic violation for ${code}`);
      expect(lines[2]).toContain('How to fix:');
      expect(lines[2]).toContain(snippet);

      const withoutIsolate = formatLimitDiagnostic(err);
      expect(withoutIsolate.split('\n')[0]).toBe(`CF ∩ VPS runtime limit violation [${code}]`);
    }
  });
});

describe('NodeWorkerLoader (worker_threads CF ∩ VPS intersection)', () => {
  const activeLoaders: NodeWorkerLoader[] = [];
  const activeClosers: (() => Promise<void>)[] = [];

  function trackLoader(loader: NodeWorkerLoader): NodeWorkerLoader {
    activeLoaders.push(loader);
    return loader;
  }

  afterEach(async () => {
    await Promise.all(activeLoaders.splice(0).map((loader) => loader.dispose()));
    await Promise.all(activeClosers.splice(0).map((close) => close()));
  });

  it('1. runs normal ESM, relative sibling, computed dynamic import, and declared { wasm } module', async () => {
    const loader = trackLoader(new NodeWorkerLoader());
    const code: IWorkerCode = {
      mainModule: 'index.js',
      modules: {
        'index.js': `
          import { greet } from './sibling.js';
          import addWasm from './add.wasm';
          export default {
            async fetch(request, env) {
              const name = new URL(request.url).searchParams.get('dyn') || 'dynamic.js';
              const dynMod = await import('./' + name);
              const inst = await WebAssembly.instantiate(addWasm);
              const sum = inst.exports.add(19, 23);
              const isMod = addWasm instanceof WebAssembly.Module;
              return Response.json({
                greeting: greet('mosetta'),
                dyn: dynMod.value,
                sum,
                isMod,
                staticFlag: env.STATIC_FLAG,
              });
            },
          };
        `,
        'sibling.js': 'export function greet(who) { return "hello " + who; }\n',
        'dynamic.js': 'export const value = "loaded-dynamically";\n',
        'add.wasm': { wasm: wasmCopy() },
      },
      env: { STATIC_FLAG: 'ok' },
    };

    const res = await loader.get('normal-esm', () => code).getEntrypoint().fetch(
      new Request('https://example.test/?dyn=dynamic.js'),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      greeting: 'hello mosetta',
      dyn: 'loaded-dynamically',
      sum: 42,
      isMod: true,
      staticFlag: 'ok',
    });
  });

  it('2. strictly rejects disallowed imports (node:fs, node:os, cloudflare:workers, node:child_process, bare fs)', async () => {
    const violations: string[] = [];
    const loader = trackLoader(new NodeWorkerLoader({
      onLimitViolation: (err) => violations.push(err.code),
    }));

    const disallowedSpecifiers = [
      'node:fs',
      'node:os',
      'cloudflare:workers',
      'node:child_process',
      'fs',
    ];

    for (const specifier of disallowedSpecifiers) {
      const code: IWorkerCode = {
        mainModule: 'index.js',
        modules: {
          'index.js': `
            import x from ${JSON.stringify(specifier)};
            export default { fetch() { return new Response(String(Boolean(x))); } };
          `,
        },
      };
      const err = await expectLimitError(
        loader.get(`bad-import-${specifier}`, () => code).getEntrypoint().fetch(new Request('https://example.test/')),
        'DISALLOWED_IMPORT',
      );
      expect(err.message).toContain(specifier);
    }

    // Dynamic disallowed import inside fetch (even wrapped by UNIVERSAL_GLUE_SOURCE).
    const dynBadCode: IWorkerCode = {
      mainModule: 'index.js',
      modules: {
        'index.js': UNIVERSAL_GLUE_SOURCE,
        'module.js': `
          export default {
            async fetch() {
              await import('node:fs');
              return new Response('nope');
            },
          };
        `,
      },
    };
    await expectLimitError(
      loader.get('bad-dyn-import', () => dynBadCode).getEntrypoint(undefined, { props: { bindings: {} } }).fetch(
        new Request('https://example.test/'),
      ),
      'DISALLOWED_IMPORT',
    );
    expect(violations.every((c) => c === 'DISALLOWED_IMPORT')).toBe(true);
    expect(violations.length).toBe(disallowedSpecifiers.length + 1);
  });

  it('3. allows permitted node:* builtins (node:crypto, node:path, node:buffer)', async () => {
    const loader = trackLoader(new NodeWorkerLoader());
    const code: IWorkerCode = {
      mainModule: 'index.js',
      modules: {
        'index.js': `
          import crypto from 'node:crypto';
          import path from 'node:path';
          import { Buffer } from 'node:buffer';
          export default {
            async fetch() {
              const hash = crypto.createHash('sha256').update('mosetta').digest('hex');
              const joined = path.posix.join('a', 'b', 'c.txt');
              const b64 = Buffer.from('ok').toString('base64');
              return Response.json({ hashLen: hash.length, joined, b64 });
            },
          };
        `,
      },
    };

    const res = await loader.get('allowed-builtins', () => code).getEntrypoint().fetch(
      new Request('https://example.test/'),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      hashLen: 64,
      joined: 'a/b/c.txt',
      b64: 'b2s=',
    });
  });

  it('4. allows process.env.NODE_ENV and strictly rejects other process.env reads with DISALLOWED_PROCESS_ENV', async () => {
    const loader = trackLoader(new NodeWorkerLoader());
    const okCode: IWorkerCode = {
      mainModule: 'index.js',
      modules: {
        'index.js': `
          export default {
            fetch() {
              return Response.json({
                nodeEnv: process.env.NODE_ENV,
                hasDeno: typeof globalThis.Deno,
              });
            },
          };
        `,
      },
    };
    const okRes = await loader.get('env-ok', () => okCode).getEntrypoint().fetch(
      new Request('https://example.test/'),
    );
    expect(await okRes.json()).toEqual({ nodeEnv: 'development', hasDeno: 'undefined' });

    const badCode: IWorkerCode = {
      mainModule: 'index.js',
      modules: {
        'index.js': UNIVERSAL_GLUE_SOURCE,
        'module.js': `
          export default {
            fetch() {
              return new Response(String(process.env.SECRET_KEY));
            },
          };
        `,
      },
    };
    const err = await expectLimitError(
      loader.get('env-bad', () => badCode).getEntrypoint(undefined, { props: { bindings: {} } }).fetch(
        new Request('https://example.test/'),
      ),
      'DISALLOWED_PROCESS_ENV',
    );
    expect(err.message).toContain('SECRET_KEY');
  });

  it('5. blocks runtime WebAssembly compilation while allowing declared { wasm } modules', async () => {
    const loader = trackLoader(new NodeWorkerLoader());
    const bytesLiteral = JSON.stringify([...ADD_WASM_BYTES]);
    const code: IWorkerCode = {
      mainModule: 'index.js',
      modules: {
        'index.js': `
          import declared from './add.wasm';
          const bytes = new Uint8Array(${bytesLiteral});
          export default {
            async fetch(req) {
              const mode = new URL(req.url).searchParams.get('mode');
              if (mode === 'compile') {
                await WebAssembly.compile(bytes);
                return new Response('should-not-happen');
              }
              if (mode === 'ctor') {
                new WebAssembly.Module(bytes);
                return new Response('should-not-happen');
              }
              if (mode === 'instantiate-bytes') {
                await WebAssembly.instantiate(bytes);
                return new Response('should-not-happen');
              }
              const inst = await WebAssembly.instantiate(declared);
              return Response.json({ sum: inst.exports.add(5, 7) });
            },
          };
        `,
        'add.wasm': { wasm: wasmCopy() },
      },
    };

    const stub = loader.get('wasm-guard', () => code).getEntrypoint();
    const ok = await stub.fetch(new Request('https://example.test/?mode=declared'));
    expect(await ok.json()).toEqual({ sum: 12 });

    await expectLimitError(stub.fetch(new Request('https://example.test/?mode=compile')), 'DISALLOWED_RUNTIME_WASM');
    await expectLimitError(stub.fetch(new Request('https://example.test/?mode=ctor')), 'DISALLOWED_RUNTIME_WASM');
    await expectLimitError(stub.fetch(new Request('https://example.test/?mode=instantiate-bytes')), 'DISALLOWED_RUNTIME_WASM');
  });

  it('6. rejects active CPU loops > maxCpuMs while allowing idle async I/O wait > maxCpuMs', async () => {
    const loader = trackLoader(new NodeWorkerLoader({
      limits: { maxCpuMs: 50 },
    }));
    const code: IWorkerCode = {
      mainModule: 'index.js',
      modules: {
        'index.js': `
          export default {
            async fetch(req) {
              const mode = new URL(req.url).searchParams.get('mode');
              if (mode === 'busy') {
                // A busy CI process can be descheduled for most of a 90 ms wall interval.
                const usage = process.threadCpuUsage?.();
                const start = Date.now();
                const spent = () => {
                  if (!usage) return Date.now() - start;
                  const { user, system } = process.threadCpuUsage(usage);
                  return (user + system) / 1000;
                };
                let acc = 0;
                while (spent() < 90) {
                  for (let n = 0; n < 1024; n++) acc += Math.sqrt(acc + 1);
                }
                return Response.json({ acc });
              }
              await new Promise((resolve) => setTimeout(resolve, 90));
              return Response.json({ slept: true });
            },
          };
        `,
      },
    };

    const stub = loader.get('cpu-cap', () => code).getEntrypoint();
    const idleRes = await stub.fetch(new Request('https://example.test/?mode=sleep'));
    expect(idleRes.status).toBe(200);
    expect(await idleRes.json()).toEqual({ slept: true });

    await expectLimitError(
      stub.fetch(new Request('https://example.test/?mode=busy')),
      'CPU_LIMIT_EXCEEDED',
    );
  });

  it('7. enforces per-request maxSubrequests cap', async () => {
    const srv = await startLocalServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('pong');
    });
    activeClosers.push(srv.close);

    const loader = trackLoader(new NodeWorkerLoader({
      limits: {
        maxSubrequests: 3,
        allowedFetchOrigins: [srv.origin],
      },
    }));
    const code: IWorkerCode = {
      mainModule: 'index.js',
      modules: {
        'index.js': `
          export default {
            async fetch(req) {
              const count = Number(new URL(req.url).searchParams.get('n') || '0');
              const target = new URL(req.url).searchParams.get('target');
              const results = [];
              for (let i = 0; i < count; i += 1) {
                const r = await fetch(target + '/ping?i=' + i);
                results.push(await r.text());
              }
              return Response.json({ count: results.length });
            },
          };
        `,
      },
    };

    const stub = loader.get('subreq-cap', () => code).getEntrypoint();
    const okRes = await stub.fetch(new Request(`https://example.test/?n=3&target=${encodeURIComponent(srv.origin)}`));
    expect(await okRes.json()).toEqual({ count: 3 });

    await expectLimitError(
      stub.fetch(new Request(`https://example.test/?n=4&target=${encodeURIComponent(srv.origin)}`)),
      'SUBREQUEST_LIMIT_EXCEEDED',
    );
  });

  it('8. enforces maxWallMs on infinite loops, terminates worker, and respawns cleanly on next request', async () => {
    const loader = trackLoader(new NodeWorkerLoader({
      limits: { maxWallMs: 150, maxCpuMs: 5_000 },
    }));
    const code: IWorkerCode = {
      mainModule: 'index.js',
      modules: {
        'index.js': `
          export default {
            fetch(req) {
              if (new URL(req.url).searchParams.get('hang') === '1') {
                while (true) {}
              }
              return Response.json({ alive: true });
            },
          };
        `,
      },
    };

    const stub = loader.get('wall-timeout', () => code).getEntrypoint();
    const err = await expectLimitError(
      stub.fetch(new Request('https://example.test/?hang=1')),
      'WALL_TIMEOUT',
    );
    expect(err.status).toBe(504);
    expect(loader.warmIsolateCount).toBe(0);

    const recovered = await stub.fetch(new Request('https://example.test/?hang=0'));
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual({ alive: true });
    expect(loader.warmIsolateCount).toBe(1);
  });

  it('9. blocks SSRF targets with BLOCKED_INTERNAL_FETCH while permitting allowedFetchOrigins', async () => {
    const srv = await startLocalServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    activeClosers.push(srv.close);

    const loader = trackLoader(new NodeWorkerLoader({
      limits: {
        allowedFetchOrigins: [srv.origin],
      },
    }));
    const code: IWorkerCode = {
      mainModule: 'index.js',
      modules: {
        'index.js': `
          export default {
            async fetch(req) {
              const target = new URL(req.url).searchParams.get('target');
              const res = await fetch(target);
              return new Response(await res.text(), { status: res.status });
            },
          };
        `,
      },
    };

    const stub = loader.get('ssrf-guard', () => code).getEntrypoint();
    for (const blocked of [
      'http://127.0.0.1:9999/secret',
      'http://169.254.169.254/latest/meta-data',
      'http://sqld:8080/query',
    ]) {
      await expectLimitError(
        stub.fetch(new Request(`https://example.test/?target=${encodeURIComponent(blocked)}`)),
        'BLOCKED_INTERNAL_FETCH',
      );
    }

    const okRes = await stub.fetch(
      new Request(`https://example.test/?target=${encodeURIComponent(`${srv.origin}/allowed`)}`),
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true });
  });

  it('10. bridges STORE_0, SECRETS, DATABASE, CALLER_OUTBOUND capabilities and SSE streaming with AbortSignal', async () => {
    const loader = trackLoader(new NodeWorkerLoader());
    const storeData = new Map<string, string>([['pages/home.json', '{"title":"Home"}']]);
    const store0: IStoreCapability = {
      get(key) {
        const val = storeData.get(key);
        if (val === undefined) return Promise.resolve(new Response('not found', { status: 404 }));
        return Promise.resolve(new Response(val, { status: 200, headers: { 'content-type': 'application/json', etag: '"v1"' } }));
      },
      conditionalGet(key, etag) {
        if (etag === '"v1"' && storeData.has(key)) return Promise.resolve(new Response(null, { status: 304 }));
        return store0.get(key);
      },
      list(prefix) {
        return Promise.resolve([...storeData.keys()]
          .filter((k) => k.startsWith(prefix))
          .map((key) => ({ key, size: storeData.get(key)!.length, etag: '"v1"' })));
      },
      put(key, body) {
        storeData.set(key, typeof body === 'string' ? body : new TextDecoder().decode(body));
        return Promise.resolve(new Response(null, { status: 200 }));
      },
      delete(key) {
        storeData.delete(key);
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    };
    const secrets = {
      get(name: string) {
        return Promise.resolve(name === 'API_KEY' ? 's3cr3t-value' : null);
      },
    };
    const database: IDatabaseRpc = {
      query(sql, params) {
        return Promise.resolve({
          columns: ['sql', 'firstParam', 'blob'],
          rows: [[sql, params[0], new Uint8Array([1, 2, 3])]],
          changes: 0,
          lastRowId: 0,
          rowsRead: 1,
          rowsWritten: 0,
        });
      },
      batch(statements) {
        return Promise.resolve(statements.map((s) => ({
          columns: ['sql'],
          rows: [[s.sql]],
          changes: 1,
          lastRowId: 1,
          rowsRead: 0,
          rowsWritten: 1,
        })));
      },
      migrate(migrations) {
        return Promise.resolve(migrations.map((m) => m.name));
      },
    };
    const callerOutbound = {
      async fetch(request: Request) {
        return Response.json({ echoedUrl: request.url, method: request.method, body: await request.text() });
      },
    };

    const capCode: IWorkerCode = {
      mainModule: 'index.js',
      modules: {
        'index.js': UNIVERSAL_GLUE_SOURCE,
        'module.js': `
          export default {
            async fetch(request, env) {
              const url = new URL(request.url);
              if (url.pathname === '/sse') {
                const encoder = new TextEncoder();
                let ticks = 0;
                const stream = new ReadableStream({
                  start(controller) {
                    const timer = setInterval(() => {
                      ticks += 1;
                      controller.enqueue(encoder.encode('data: tick-' + ticks + '\\n\\n'));
                      if (ticks >= 10) {
                        clearInterval(timer);
                        controller.close();
                      }
                    }, 15);
                    request.signal.addEventListener('abort', () => {
                      clearInterval(timer);
                      try { controller.close(); } catch {}
                    }, { once: true });
                  },
                });
                return new Response(stream, {
                  status: 200,
                  headers: { 'content-type': 'text/event-stream' },
                });
              }

              await env.STORE_0.put('pages/new.json', '{"ok":true}');
              const getRes = await env.STORE_0.get('pages/new.json');
              const condRes = await env.STORE_0.conditionalGet('pages/home.json', '"v1"');
              const listed = await env.STORE_0.list('pages/');
              const secretVal = await env.SECRETS.get('API_KEY');
              const dbRes = await env.DATABASE.query('SELECT ?', [new Uint8Array([9, 8])]);
              const outRes = await env.CALLER_OUTBOUND.fetch('https://peer.test/echo', {
                method: 'POST',
                body: 'hi-peer',
              });

              return Response.json({
                stored: await getRes.json(),
                condStatus: condRes.status,
                listedCount: listed.length,
                secretVal,
                dbBlobBytes: [...dbRes.rows[0][2]],
                dbParamBytes: [...dbRes.rows[0][1]],
                outbound: await outRes.json(),
              });
            },
          };
        `,
      },
    };

    const bindings = {
      STORE_0: store0,
      SECRETS: secrets,
      DATABASE: database,
      CALLER_OUTBOUND: callerOutbound,
    };

    const stub = loader.get('caps-and-sse', () => capCode).getEntrypoint(undefined, { props: { bindings } });
    const capRes = await stub.fetch(new Request('https://example.test/caps'));
    expect(capRes.status).toBe(200);
    expect(await capRes.json()).toEqual({
      stored: { ok: true },
      condStatus: 304,
      listedCount: 2,
      secretVal: 's3cr3t-value',
      dbBlobBytes: [1, 2, 3],
      dbParamBytes: [9, 8],
      outbound: { echoedUrl: 'https://peer.test/echo', method: 'POST', body: 'hi-peer' },
    });

    // Test SSE streaming + client AbortSignal cleanup.
    const ac = new AbortController();
    const sseRes = await stub.fetch(new Request('https://example.test/sse', { signal: ac.signal }));
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toBe('text/event-stream');

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const received: string[] = [];
    const first = await reader.read();
    expect(first.done).toBe(false);
    received.push(decoder.decode(first.value));
    const second = await reader.read();
    expect(second.done).toBe(false);
    received.push(decoder.decode(second.value));

    ac.abort();
    await reader.cancel();
    expect(received.join('')).toContain('data: tick-1');
    expect(received.join('')).toContain('data: tick-2');
  });

  it('11. evicts oldest warm isolate when maxWarmIsolates is exceeded and supports ephemeral load()', async () => {
    const loader = trackLoader(new NodeWorkerLoader({ maxWarmIsolates: 2 }));
    const makeCode = (label: string): IWorkerCode => ({
      mainModule: 'index.js',
      modules: {
        'index.js': `export default { fetch() { return Response.json({ label: ${JSON.stringify(label)} }); } };`,
      },
    });

    const r1 = await loader.get('iso-1', () => makeCode('one')).getEntrypoint().fetch(new Request('https://example.test/'));
    expect(await r1.json()).toEqual({ label: 'one' });
    const r2 = await loader.get('iso-2', () => makeCode('two')).getEntrypoint().fetch(new Request('https://example.test/'));
    expect(await r2.json()).toEqual({ label: 'two' });
    expect(loader.warmIsolateCount).toBe(2);
    expect(loader.warmIsolateKeys()).toEqual(['iso-1', 'iso-2']);

    // Touch iso-1 so iso-2 becomes the LRU oldest.
    await loader.get('iso-1', () => makeCode('one')).getEntrypoint().fetch(new Request('https://example.test/'));
    expect(loader.warmIsolateKeys()).toEqual(['iso-2', 'iso-1']);

    // Adding iso-3 evicts iso-2.
    const r3 = await loader.get('iso-3', () => makeCode('three')).getEntrypoint().fetch(new Request('https://example.test/'));
    expect(await r3.json()).toEqual({ label: 'three' });
    expect(loader.warmIsolateCount).toBe(2);
    expect(loader.warmIsolateKeys()).toEqual(['iso-1', 'iso-3']);

    // Ephemeral load() does not occupy warm slots.
    const eph = await loader.load(makeCode('ephemeral')).getEntrypoint().fetch(new Request('https://example.test/'));
    expect(await eph.json()).toEqual({ label: 'ephemeral' });
    expect(loader.warmIsolateCount).toBe(2);
  });

  it('12. runs multi-module JS + declared .wasm 100% in-RAM with ZERO temp directories on disk and blocks file:// and ../ escapes', async () => {
    const tmpRoot = os.tmpdir();
    const beforeTmpEntries = new Set(
      (await fs.readdir(tmpRoot)).filter((entry) => entry.startsWith('mosetta-dev-isolates-')),
    );
    const nonExistentIsolatesDir = path.join(tmpRoot, `mosetta-no-disk-${crypto.randomUUID()}`);

    const loader = trackLoader(new NodeWorkerLoader());

    const multiCode: IWorkerCode = {
      mainModule: 'entry/index.js',
      modules: {
        'entry/index.js': `
          import { double } from '../lib/math.js';
          import bareSibling from 'shared/tag.js';
          import addWasm from '../wasm/add.wasm';
          export default {
            async fetch(request) {
              const mode = new URL(request.url).searchParams.get('mode');
              if (mode === 'escape-root') {
                await import('../../escape.js');
                return new Response('should-not-happen');
              }
              if (mode === 'escape-file') {
                await import('file:///etc/hosts');
                return new Response('should-not-happen');
              }
              if (mode === 'unknown-bare') {
                await import('lodash');
                return new Response('should-not-happen');
              }
              const resolvedViaMeta = new URL('../lib/math.js', import.meta.url).href;
              const dyn = await import(resolvedViaMeta);
              const inst = await WebAssembly.instantiate(addWasm);
              return Response.json({
                metaUrl: import.meta.url,
                doubled: double(6),
                dynDoubled: dyn.double(7),
                tag: bareSibling,
                sum: inst.exports.add(20, 22),
              });
            },
          };
        `,
        'lib/math.js': 'export function double(n) { return n * 2; }\n',
        'shared/tag.js': 'export default "in-ram-ok";\n',
        'wasm/add.wasm': { wasm: wasmCopy() },
      },
    };

    const stub = loader.get('in-ram-multi', () => multiCode).getEntrypoint();
    const okRes = await stub.fetch(new Request('https://example.test/'));
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      metaUrl: 'mosetta-isolate:///entry/index.js',
      doubled: 12,
      dynDoubled: 14,
      tag: 'in-ram-ok',
      sum: 42,
    });

    // Verify traversal past root, file://, and unknown bare package all fail with DISALLOWED_IMPORT.
    const rootEscapeErr = await expectLimitError(
      stub.fetch(new Request('https://example.test/?mode=escape-root')),
      'DISALLOWED_IMPORT',
    );
    expect(rootEscapeErr.message).toContain('escapes isolate directory');

    const fileEscapeErr = await expectLimitError(
      stub.fetch(new Request('https://example.test/?mode=escape-file')),
      'DISALLOWED_IMPORT',
    );
    expect(fileEscapeErr.message).toContain('escapes isolate directory');

    await expectLimitError(
      stub.fetch(new Request('https://example.test/?mode=unknown-bare')),
      'DISALLOWED_IMPORT',
    );

    // Also verify top-level root escape from root module (`../escape.js`).
    const rootModuleEscape: IWorkerCode = {
      mainModule: 'index.js',
      modules: {
        'index.js': `
          import '../escape.js';
          export default { fetch() { return new Response('nope'); } };
        `,
      },
    };
    const topEscapeErr = await expectLimitError(
      loader.get('top-escape', () => rootModuleEscape).getEntrypoint().fetch(new Request('https://example.test/')),
      'DISALLOWED_IMPORT',
    );
    expect(topEscapeErr.message).toContain('escapes isolate directory');

    // Confirm ZERO directories or files were created on disk (neither nonExistentIsolatesDir nor tmpdir entries).
    await expect(fs.access(nonExistentIsolatesDir)).rejects.toThrow();
    const afterTmpEntries = (await fs.readdir(tmpRoot)).filter((entry) => entry.startsWith('mosetta-dev-isolates-'));
    const newlyCreated = afterTmpEntries.filter((entry) => !beforeTmpEntries.has(entry));
    expect(newlyCreated).toEqual([]);
  });
});
