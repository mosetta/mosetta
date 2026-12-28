import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { REGISTRY_MIGRATIONS } from '@mosetta/tenancy';
import {
  CONTROL_API_PREFIX,
  RuntimeBinaryResolver,
  RuntimeControlClient,
  RuntimeHostError,
  createRuntime,
  resolveRuntimeBinary,
} from '../src/runtime-host';
import {
  PlatformBundleBuilder,
  createNativeInvokeFetcher,
  createNativeSqlDatabase,
  handleApiRequest,
  handleAuthRequest,
  handleIdpRequest,
  handlePlatformRequest,
  startNativePlatform,
} from '../src/platform';
import { startNativeDevRuntime } from '../src/dev';
import type { IRuntimeHostHandle } from '../src/runtime-host';
import type { INativeDatabaseBinding, INativeQueryResult, INativeWorkerEnv } from '../src/platform';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function createNodeSqliteBinding(): { db: DatabaseSync; binding: INativeDatabaseBinding } {
  const db = new DatabaseSync(':memory:');
  const execQuery = (sql: string, params: readonly unknown[] = []): INativeQueryResult => {
    const stmt = db.prepare(sql);
    const trimmed = sql.trimStart().toUpperCase();
    const isRead = trimmed.startsWith('SELECT') || trimmed.startsWith('WITH') || trimmed.startsWith('PRAGMA');
    if (isRead) {
      const rowsObj = stmt.all(...(params as (string | number | null | Uint8Array)[])) as Record<string, unknown>[];
      const columns = rowsObj.length > 0 ? Object.keys(rowsObj[0]) : [];
      const rows = rowsObj.map((r) => columns.map((c) => r[c]));
      return { columns, rows, changes: 0 };
    }
    const info = stmt.run(...(params as (string | number | null | Uint8Array)[]));
    return { columns: [], rows: [], changes: Number(info.changes), lastRowId: Number(info.lastInsertRowid) };
  };

  const binding: INativeDatabaseBinding = {
    query(sql, params) {
      return Promise.resolve(execQuery(sql, params));
    },
    batch(statements) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const out = statements.map((s) => execQuery(s.sql, s.params));
        db.exec('COMMIT');
        return Promise.resolve(out);
      } catch (err) {
        db.exec('ROLLBACK');
        return Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
    },
    migrate(migrations) {
      const applied: string[] = [];
      for (const m of migrations) {
        db.exec(m.sql);
        applied.push(m.name);
      }
      return Promise.resolve(applied);
    },
  };
  return { db, binding };
}

function createMockRuntimeHandle(overrides: Partial<IRuntimeHostHandle> = {}): {
  handle: IRuntimeHostHandle;
  deployed: Array<{ tenantKey: string; version: number }>;
  routes: Array<{ host: string }>;
  secrets: Map<string, string>;
  objects: Map<string, { body: string; contentType?: string }>;
  migrations: string[];
  closed: { value: boolean };
} {
  const deployed: Array<{ tenantKey: string; version: number }> = [];
  const routes: Array<{ host: string }> = [];
  const secrets = new Map<string, string>();
  const objects = new Map<string, { body: string; contentType?: string }>();
  const migrations: string[] = [];
  const closed = { value: false };
  let versionCounter = 0;

  const handle: IRuntimeHostHandle = {
    url: 'http://127.0.0.1:41000',
    internalUrl: 'http://127.0.0.1:41001',
    pid: 99999,
    dataDir: '/tmp/mock-rt',
    engine: 'mock',
    deployModule(spec) {
      versionCounter += 1;
      deployed.push({ tenantKey: spec.tenantKey, version: versionCounter });
      return Promise.resolve({
        ok: true,
        tenantKey: spec.tenantKey,
        moduleId: spec.tenantKey,
        version: versionCounter,
        entry: spec.entry ?? 'index.mjs',
        moduleCount: Object.keys(spec.modules).length,
        evicted: 1,
      });
    },
    evictModule(spec) {
      return Promise.resolve({ ok: true, evictedIds: [spec.tenantKey ?? ''], contextsEvicted: 1 });
    },
    registerRoute(route) {
      routes.push({ host: route.host });
      return Promise.resolve({ ok: true, host: route.host });
    },
    invalidateCache(spec) {
      return Promise.resolve({ ok: true, scope: spec?.scope ?? 'all' });
    },
    setSecret(secret) {
      secrets.set(`${secret.projectId}:${secret.name}`, secret.value);
      return Promise.resolve({ ok: true });
    },
    putObject(obj) {
      const body = obj.body ?? (obj.bodyBase64 ? Buffer.from(obj.bodyBase64, 'base64').toString('utf8') : '');
      objects.set(`${obj.bucket}/${obj.key}`, { body, contentType: obj.contentType });
      return Promise.resolve({ ok: true, size: body.length, etag: '"etag-1"' });
    },
    migrateSql(namespace, list) {
      migrations.push(...list.map((m) => `${namespace}:${m.name}`));
      return Promise.resolve({ ok: true, namespace, applied: list.map((m) => m.name) });
    },
    health() {
      return Promise.resolve({
        ok: true,
        pid: 99999,
        version: '0.1.0',
        engine: 'mock',
        httpAddr: '127.0.0.1:41000',
        internalAddr: '127.0.0.1:41001',
        dataDir: '/tmp/mock-rt',
        platformDomain: 'mosetta.local',
        projectsDomain: 'sites.mosetta.local',
        modules: [],
        routes: [],
        orchestrator: {},
        engineStats: {},
        sql: { openDbs: 1, totalWrites: 0, totalGroups: 0, maxGroupSize: 0, totalReads: 0 },
        edgeCache: {},
      });
    },
    async *logs() {
      await Promise.resolve();
      yield { seq: 1, tsMs: Date.now(), level: 'info', category: 'server.started', message: 'ready' };
    },
    close() {
      closed.value = true;
      return Promise.resolve();
    },
    [Symbol.asyncDispose]() {
      closed.value = true;
      return Promise.resolve();
    },
    ...overrides,
  };

  return { handle, deployed, routes, secrets, objects, migrations, closed };
}

describe('RuntimeBinaryResolver', () => {
  it('follows strict precedence: explicit > env > local-release > local-debug > optional-package', () => {
    const explicitPath = path.resolve('/explicit/mosetta-rt');
    const envPath = path.resolve('/env/mosetta-rt');
    const pkgRoot = path.resolve('/pkg');
    const releaseBin = path.join(pkgRoot, 'native', 'target', 'release', 'mosetta-rt');
    const debugBin = path.join(pkgRoot, 'native', 'target', 'debug', 'mosetta-rt');
    const optBin = path.resolve('/opt/mosetta-rt');
    const existing = new Set<string>([explicitPath, envPath, releaseBin, debugBin, optBin]);
    const existsSync = (p: string): boolean => existing.has(p);

    expect(resolveRuntimeBinary({ binaryPath: explicitPath, existsSync }))
      .toEqual({ path: explicitPath, source: 'explicit' });

    expect(resolveRuntimeBinary({ env: { MOSETTA_RT_BIN: envPath }, existsSync }))
      .toEqual({ path: envPath, source: 'env' });

    expect(RuntimeBinaryResolver.resolve({ env: {}, packageRoot: pkgRoot, platform: 'linux', arch: 'x64', existsSync }))
      .toEqual({ path: releaseBin, source: 'local-release' });

    existing.delete(releaseBin);
    expect(RuntimeBinaryResolver.resolve({ env: {}, packageRoot: pkgRoot, platform: 'linux', arch: 'x64', existsSync }))
      .toEqual({ path: debugBin, source: 'local-debug' });

    existing.delete(debugBin);
    expect(RuntimeBinaryResolver.resolve({
      env: {},
      packageRoot: pkgRoot,
      platform: 'linux',
      arch: 'x64',
      existsSync,
      resolvePackage: (name) => (name === '@mosetta/runtime-host-linux-x64' ? optBin : null),
    })).toEqual({ path: optBin, source: 'optional-package' });
  });

  it('resolves win32-x64 mosetta-rt.exe across explicit, env, local builds, and @mosetta/runtime-host-win32-x64', () => {
    const winRoot = path.resolve('/win-pkg');
    const winExplicit = path.resolve('/win-bin/mosetta-rt.exe');
    const winEnv = path.resolve('/win-env/mosetta-rt.exe');
    const winRelease = path.join(winRoot, 'native', 'target', 'release', 'mosetta-rt.exe');
    const winDebug = path.join(winRoot, 'native', 'target', 'debug', 'mosetta-rt.exe');
    const winPkgBin = path.join(winRoot, 'node_modules', '@mosetta', 'runtime-host-win32-x64', 'bin', 'mosetta-rt.exe');
    const existing = new Set<string>([winExplicit, winEnv, winRelease, winDebug, winPkgBin]);
    const existsSync = (p: string): boolean => existing.has(p);

    expect(resolveRuntimeBinary({ binaryPath: winExplicit, platform: 'win32', arch: 'x64', existsSync }))
      .toEqual({ path: winExplicit, source: 'explicit' });

    expect(resolveRuntimeBinary({ env: { MOSETTA_RT_BIN: winEnv }, platform: 'win32', arch: 'x64', existsSync }))
      .toEqual({ path: winEnv, source: 'env' });

    expect(RuntimeBinaryResolver.resolve({ env: {}, packageRoot: winRoot, platform: 'win32', arch: 'x64', existsSync }))
      .toEqual({ path: winRelease, source: 'local-release' });

    existing.delete(winRelease);
    expect(RuntimeBinaryResolver.resolve({ env: {}, packageRoot: winRoot, platform: 'win32', arch: 'x64', existsSync }))
      .toEqual({ path: winDebug, source: 'local-debug' });

    existing.delete(winDebug);
    expect(RuntimeBinaryResolver.resolve({
      env: {},
      packageRoot: winRoot,
      platform: 'win32',
      arch: 'x64',
      existsSync,
      resolvePackage: (name) => (name === '@mosetta/runtime-host-win32-x64' ? winPkgBin : null),
    })).toEqual({ path: winPkgBin, source: 'optional-package' });
  });

  it('throws typed RuntimeHostError when binary cannot be found', () => {
    const never = (): boolean => false;
    expect(() => resolveRuntimeBinary({ binaryPath: '/nope/bin', existsSync: never }))
      .toThrowError(RuntimeHostError);
    expect(() => resolveRuntimeBinary({ env: { MOSETTA_RT_BIN: '/nope/env' }, existsSync: never }))
      .toThrowError(/MOSETTA_RT_BIN/);
    expect(() => resolveRuntimeBinary({
      env: {},
      packageRoot: '/nope',
      platform: 'darwin',
      arch: 'arm64',
      existsSync: never,
      resolvePackage: () => null,
    })).toThrowError(/Could not locate mosetta-rt/);
    expect(() => resolveRuntimeBinary({
      env: {},
      packageRoot: '/nope',
      platform: 'win32',
      arch: 'x64',
      existsSync: never,
      resolvePackage: () => null,
    })).toThrowError(/win32-x64/);
  });
});

describe('RuntimeControlClient', () => {
  it('calls every Control Plane endpoint with Bearer auth and parses NDJSON + SSE logs', async () => {
    const calls: Array<{ method: string; url: string; auth: string | null; body?: unknown }> = [];
    const fetchImpl: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method: init?.method ?? 'GET', url, auth: headers.get('authorization'), body });

      if (url.includes('/logs?format=ndjson')) {
        return Promise.resolve(new Response(
          `${JSON.stringify({ seq: 1, tsMs: 100, level: 'info', category: 'a', message: 'm1' })}\n`
          + `${JSON.stringify({ seq: 2, tsMs: 101, level: 'warn', category: 'b', message: 'm2' })}`,
          { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
        ));
      }
      if (url.includes('/logs?format=sse')) {
        return Promise.resolve(new Response(
          `id: 3\nevent: module.deployed\ndata: ${JSON.stringify({ seq: 3, tsMs: 102, level: 'info', category: 'module.deployed', message: 'ok' })}\n\n`,
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ));
      }
      return Promise.resolve(Response.json({
        ok: true,
        scope: 'all',
        host: 'localhost',
        version: 1,
        evictedIds: [],
        contextsEvicted: 0,
        shuttingDown: true,
        applied: ['0001'],
        namespace: 'registry',
        size: 3,
      }));
    };

    const client = new RuntimeControlClient({
      internalUrl: 'http://127.0.0.1:9001/',
      controlToken: 'secret-tok',
      fetchImpl,
    });

    const oldFetch = vi.fn(() => Promise.resolve(Response.json({ ok: true })));
    const older = new RuntimeControlClient({
      internalUrl: 'http://127.0.0.1:9001/', controlToken: 'local-token', fetchImpl: oldFetch,
    });
    await expect(older.deployModule({
      tenantKey: 'prj:demo:main', modules: { 'index.mjs': 'export default {}' }, contextPolicy: 'isolated',
    })).rejects.toThrow('does not support isolated JS contexts');
    expect(oldFetch).toHaveBeenCalledTimes(1);

    await client.status();
    await client.deployModule({ tenantKey: 'sys:api', modules: { 'index.mjs': 'export default {}' } });
    await client.evictModule({ tenantKey: 'sys:api' });
    await client.registerRoute({ host: 'localhost', target: { kind: 'project', projectId: 'dev' } });
    await client.invalidateCache({ scope: 'all' });
    await client.setSecret({ projectId: 'sys:api', name: 'K', value: 'V' });
    await client.putObject({ bucket: 'code', key: 'a.js', body: '1+1' });
    await client.migrateSql('registry', [{ name: '0001', sql: 'SELECT 1;' }]);
    await client.shutdown();

    const ndjsonLogs = [];
    for await (const entry of client.logs({ format: 'ndjson', follow: false })) ndjsonLogs.push(entry);
    expect(ndjsonLogs).toHaveLength(2);
    expect(ndjsonLogs[0].seq).toBe(1);
    expect(ndjsonLogs[1].message).toBe('m2');

    const sseLogs = [];
    for await (const entry of client.logs({ format: 'sse', follow: false })) sseLogs.push(entry);
    expect(sseLogs).toHaveLength(1);
    expect(sseLogs[0].category).toBe('module.deployed');

    expect(calls.every((c) => c.auth === 'Bearer secret-tok')).toBe(true);
    expect(calls.every((c) => c.url.includes(CONTROL_API_PREFIX))).toBe(true);
  });

  it('surfaces HTTP, JSON parse, and transport errors as RuntimeHostError', async () => {
    const errClient = new RuntimeControlClient({
      internalUrl: 'http://127.0.0.1:9001',
      controlToken: 'tok',
      fetchImpl: (input) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (u.includes('/status')) return Promise.resolve(Response.json({ ok: false, error: 'denied' }, { status: 401 }));
        if (u.includes('/evict')) return Promise.resolve(new Response('not-json', { status: 200 }));
        if (u.includes('/logs')) return Promise.resolve(new Response('forbidden', { status: 403 }));
        return Promise.reject(new Error('ECONNREFUSED'));
      },
    });

    await expect(errClient.status()).rejects.toThrowError(/denied/);
    await expect(errClient.evictModule({ tenantKey: 'x' })).rejects.toThrowError(/Invalid JSON/);
    await expect(errClient.shutdown()).rejects.toThrowError(/ECONNREFUSED/);

    const readLogs = async (): Promise<void> => {
      for await (const _e of errClient.logs()) {
        // unreachable
      }
    };
    await expect(readLogs()).rejects.toThrowError(/HTTP 403/);
  });
});

describe('createRuntime process lifecycle (Node stub)', () => {
  it.skipIf(process.platform === 'win32')('spawns binary with MOSETTA_RT_CONTROL_TOKEN in env only, handles ready announcement, and closes cleanly', async () => {
    const dir = makeTempDir('mosetta-rt-stub-');
    const stubBin = path.join(dir, 'fake-mosetta-rt.mjs');
    const argvDump = path.join(dir, 'argv.json');
    fs.writeFileSync(
      stubBin,
      [
        '#!/usr/bin/env node',
        'import fs from "node:fs";',
        'import http from "node:http";',
        `fs.writeFileSync(${JSON.stringify(argvDump)}, JSON.stringify(process.argv.slice(2)));`,
        'const token = process.env.MOSETTA_RT_CONTROL_TOKEN;',
        'const server = http.createServer((req, res) => {',
        '  if (req.headers.authorization !== "Bearer " + token) { res.writeHead(401); res.end("{}"); return; }',
        '  if (req.url?.endsWith("/status")) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, pid: process.pid, version: "0.1.0", engine: "mock", httpAddr: "127.0.0.1:1", internalAddr: "127.0.0.1:2", dataDir: null, platformDomain: "mosetta.local", projectsDomain: "sites.mosetta.local", modules: [], routes: [], orchestrator: {}, engineStats: {}, sql: { openDbs: 0, totalWrites: 0, totalGroups: 0, maxGroupSize: 0, totalReads: 0 }, edgeCache: {} })); return; }',
        '  if (req.url?.endsWith("/shutdown")) { res.writeHead(200, { "content-type": "application/json", "connection": "close" }); res.end(JSON.stringify({ ok: true, shuttingDown: true }), () => { server.close(); setTimeout(() => process.exit(0), 10); }); return; }',
        '  res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true }));',
        '});',
        'server.listen(0, "127.0.0.1", () => {',
        '  const addr = server.address();',
        '  console.log("starting...");',
        '  console.log(JSON.stringify({ event: "ready", pid: process.pid, httpAddr: "127.0.0.1:59999", internalAddr: "127.0.0.1:" + String(addr.port), engine: "mock" }));',
        '});',
      ].join('\n'),
      { mode: 0o755 },
    );

    const handle = await createRuntime({
      binaryPath: stubBin,
      port: 0,
      internalPort: 0,
      platformDomain: 'test.local',
      projectsDomain: 'sites.test.local',
      workers: 2,
      mock: true,
      disableRateLimit: true,
      disableEdgeCache: true,
      role: 'primary',
      controlToken: 'env-only-secret-token',
    });

    try {
      expect(handle.url).toBe('http://127.0.0.1:59999');
      expect(handle.pid).toBeGreaterThan(0);
      const argv = JSON.parse(fs.readFileSync(argvDump, 'utf8')) as string[];
      expect(argv.join(' ')).not.toContain('env-only-secret-token');
      const status = await handle.health();
      expect(status.ok).toBe(true);
    } finally {
      await handle[Symbol.asyncDispose]();
    }
    expect(fs.existsSync(handle.dataDir)).toBe(false);
  });

  it('rejects with PROCESS_EXITED if child crashes before ready announcement', async () => {
    const stderr: string[] = [];
    if (process.platform === 'win32') {
      await expect(createRuntime({
        binaryPath: process.execPath,
        onStderr: (line) => stderr.push(line),
      })).rejects.toThrowError(/exited before becoming ready/);
      expect(stderr.length).toBeGreaterThan(0);
      return;
    }
    const dir = makeTempDir('mosetta-rt-crash-');
    const crashBin = path.join(dir, 'crash-rt.mjs');
    fs.writeFileSync(crashBin, '#!/usr/bin/env node\nconsole.error("fatal boom");\nprocess.exit(2);\n', { mode: 0o755 });
    await expect(createRuntime({
      binaryPath: crashBin,
      onStderr: (line) => stderr.push(line),
    })).rejects.toThrowError(/fatal boom/);
    expect(stderr).toContain('fatal boom');
  });
});

describe('Platform system role workers & adapters (in-process unit coverage)', () => {
  it('runs idp, auth, api, and platform workers over real node:sqlite REGISTRY_MIGRATIONS', async () => {
    const { db, binding } = createNodeSqliteBinding();
    await binding.migrate(REGISTRY_MIGRATIONS);

    const keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const privJwk = await crypto.subtle.exportKey('jwk', keyPair.privateKey);
    const secrets = new Map<string, string>([
      ['OIDC_ISSUER', 'https://idp.mosetta.local'],
      ['OIDC_CLIENT_ID', 'mosetta-local'],
      ['OIDC_CLIENT_SECRET', 'mosetta-local-secret'],
      ['IDENTITY_ISSUER', 'https://auth.mosetta.local'],
      ['IDENTITY_AUDIENCE', 'mosetta'],
      ['IDENTITY_SIGNING_KEYS', JSON.stringify({ keys: [{ ...privJwk, kid: 'k1', alg: 'ES256', use: 'sig' }] })],
      ['IDENTITY_ACTIVE_KID', 'k1'],
      ['IDENTITY_INTERNAL_SECRET', 'internal-secret-32-bytes-minimum!!'],
      ['CABINET_ORIGIN', 'https://platform.mosetta.local'],
      ['PLATFORM_ORIGIN', 'https://platform.mosetta.local'],
      ['API_ORIGIN', 'https://api.mosetta.local'],
      ['CODE_ORIGIN', 'https://code.mosetta.local'],
      ['E2E_SIGN_IN_SECRET', 'e2e-secret-for-unit-test-only-123456'],
      ['E2E_SIGN_IN_ALLOWLIST', 'owner@mosetta.local'],
    ]);
    const stored = new Map<string, { body: string; contentType: string }>();

    const env: INativeWorkerEnv = {
      DATABASE: binding,
      SECRETS: {
        get(name) {
          return Promise.resolve(secrets.get(name) ?? null);
        },
      },
      STORE: {
        get(key, bucket) {
          const hit = stored.get(`${bucket ?? 'code'}/${key}`);
          return Promise.resolve(hit ? { found: true, body: hit.body, contentType: hit.contentType, size: hit.body.length } : { found: false });
        },
        put(key, body, opts) {
          const text = typeof body === 'string' ? body : new TextDecoder().decode(body);
          stored.set(`${opts?.bucket ?? 'code'}/${key}`, { body: text, contentType: opts?.contentType ?? 'text/plain' });
          return Promise.resolve({ ok: true, size: text.length, etag: '"e1"' });
        },
        head() {
          return Promise.resolve({ found: false });
        },
        delete() {
          return Promise.resolve({ deleted: false });
        },
        list() {
          return Promise.resolve({ items: [], isTruncated: false });
        },
      },
      INVOKE: {
        async fetch(input, init) {
          const req = input instanceof Request ? input : new Request(input, init);
          const target = req.headers.get('x-mosetta-target-worker');
          if (target === 'sys:idp') return await handleIdpRequest(req, env);
          return Response.json({ ok: true });
        },
      },
    };

    // sqlAdapter sanity
    const sqlDb = createNativeSqlDatabase(binding);
    const countBefore = await sqlDb.prepare('SELECT COUNT(*) AS c FROM projects').first<{ c: number }>();
    expect(Number(countBefore?.c)).toBe(0);

    // invoke fetcher sanity
    const idpFetcher = createNativeInvokeFetcher(env.INVOKE, 'sys:idp');
    const discResp = await idpFetcher.fetch(new Request('https://idp.mosetta.local/.well-known/openid-configuration'));
    expect(discResp.status).toBe(200);
    const jwksResp = await handleIdpRequest(new Request('https://idp.mosetta.local/jwks'), env);
    expect((await jwksResp.json() as { keys: unknown[] }).keys).toHaveLength(1);
    const authzResp = await handleIdpRequest(
      new Request('https://idp.mosetta.local/authorize?client_id=mosetta-local&redirect_uri=https://auth.mosetta.local/cb&persona=owner&state=s1'),
      env,
    );
    expect(authzResp.status).toBe(302);
    const code = new URL(authzResp.headers.get('location')!).searchParams.get('code')!;
    const tokResp = await handleIdpRequest(
      new Request('https://idp.mosetta.local/token', {
        method: 'POST',
        body: new URLSearchParams({ code, client_id: 'mosetta-local' }).toString(),
      }),
      env,
    );
    expect(tokResp.status).toBe(200);
    expect((await tokResp.json() as { id_token: string }).id_token.split('.')).toHaveLength(3);

    // auth worker (real @mosetta/auth-service)
    const authHealth = await handleAuthRequest(new Request('https://auth.mosetta.local/__mosetta_auth_health__'), env);
    expect(authHealth.status).toBe(200);
    const authJwks = await handleAuthRequest(new Request('https://auth.mosetta.local/.well-known/jwks.json'), env);
    expect(authJwks.status).toBe(200);
    const authOidc = await handleAuthRequest(new Request('https://auth.mosetta.local/.well-known/oauth-authorization-server'), env);
    expect(authOidc.status).toBe(200);

    // api worker (real @mosetta/tenancy SqlRegistry)
    const apiDisc = await handleApiRequest(new Request('https://api.mosetta.local/.well-known/oauth-protected-resource'), env);
    expect(apiDisc.status).toBe(200);
    const createRes = await handleApiRequest(new Request('https://api.mosetta.local/v1/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subdomain: 'shop', ownerId: 'owner-1', ownerEmail: 'owner@mosetta.local' }),
    }), env);
    expect(createRes.status).toBe(201);
    const createdBody = await createRes.json() as { project: { id: string; subdomain: string } };
    expect(createdBody.project.subdomain).toBe('shop');

    const listRes = await handleApiRequest(new Request('https://api.mosetta.local/v1/projects'), env);
    expect(((await listRes.json()) as { projects: unknown[] }).projects).toHaveLength(1);

    const assetRes = await handleApiRequest(new Request(`https://api.mosetta.local/v1/projects/${createdBody.project.id}/assets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'assets/app.js', body: 'export const ok = true;' }),
    }), env);
    expect(assetRes.status).toBe(201);

    // platform worker
    const platDisc = await handlePlatformRequest(new Request('https://platform.mosetta.local/.well-known/oauth-protected-resource'), env);
    expect(platDisc.status).toBe(200);
    const platStatus = await handlePlatformRequest(new Request('https://platform.mosetta.local/__mosetta_platform_status__?subdomain=shop'), env);
    const platJson = await platStatus.json() as { projectCount: number; project?: { subdomain: string } };
    expect(platJson.projectCount).toBe(1);
    expect(platJson.project?.subdomain).toBe('shop');
    const platHtml = await handlePlatformRequest(new Request('https://platform.mosetta.local/'), env);
    expect(await platHtml.text()).toContain('Mosetta Platform');

    db.close();
  });

  it('bundles all 4 system roles via esbuild and wires startNativePlatform + startNativeDevRuntime', async () => {
    const bundles = await PlatformBundleBuilder.buildAll();
    expect(bundles.idp.length).toBeGreaterThan(500);
    expect(bundles.auth.length).toBeGreaterThan(5_000);
    expect(bundles.api.length).toBeGreaterThan(5_000);
    expect(bundles.platform.length).toBeGreaterThan(5_000);

    const mock = createMockRuntimeHandle();
    const platform = await startNativePlatform({ runtimeHandle: mock.handle, bundles });
    expect(mock.migrations.length).toBeGreaterThanOrEqual(REGISTRY_MIGRATIONS.length);
    expect(mock.deployed.map((d) => d.tenantKey).sort()).toEqual(['prj:*:main', 'sys:api', 'sys:auth', 'sys:idp', 'sys:platform']);
    const projDeploy = await platform.deployProject({ projectId: 'demo', modules: { 'index.mjs': 'export default {}' } });
    expect(projDeploy.tenantKey).toBe('prj:demo:main');
    await platform.close();

    const devMock = createMockRuntimeHandle();
    const dev = await startNativeDevRuntime({ runtimeHandle: devMock.handle, projectId: 'local' });
    const s1 = await dev.syncBuild({ 'app.js': 'console.log(1);', 'tiles\\hello\\style.css': 'body{}' });
    expect(s1.uploaded).toBe(2);
    expect(s1.unchanged).toBe(0);
    expect(devMock.objects.has('code/dev/local/tiles/hello/style.css')).toBe(true);
    const s2 = await dev.syncBuild(new Map([['app.js', 'console.log(1);'], ['tiles/hello/style.css', 'body{color:red}']]));
    expect(s2.uploaded).toBe(1);
    expect(s2.unchanged).toBe(1);
    await dev.reportStatus({ ok: false, buildError: 'syntax error' });
    await dev.close();
  });
});
