import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createRuntime, resolveRuntimeBinary } from '../src/runtime-host';
import { PlatformBundleBuilder, startNativePlatform } from '../src/platform';
import { startNativeDevRuntime } from '../src/dev';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function detectNativeBinary(): string | null {
  try {
    return resolveRuntimeBinary().path;
  } catch {
    return null;
  }
}

const NATIVE_BIN = detectNativeBinary();
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * Direct HTTP/1.1 request helper supporting arbitrary `Host` headers
 * (Node's Fetch API / undici strips user-supplied `Host` headers).
 */
function httpRequest(
  baseUrl: string,
  reqPath: string,
  options: {
    method?: string;
    host?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; json: <T = unknown>() => T }> {
  const parsed = new URL(baseUrl);
  const bodyBuf = options.body !== undefined
    ? (typeof options.body === 'string' ? Buffer.from(options.body, 'utf8') : options.body)
    : undefined;
  const headers: Record<string, string> = {
    ...(options.headers ?? {}),
    ...(options.host ? { host: options.host } : {}),
    ...(bodyBuf ? { 'content-length': String(bodyBuf.byteLength) } : {}),
  };

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port || 80),
        path: reqPath,
        method: options.method ?? 'GET',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text,
            json: <T = unknown>() => JSON.parse(text) as T,
          });
        });
      },
    );
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe.skipIf(!NATIVE_BIN)('mosetta-rt live native E2E (Control Plane + Full Platform + Backup + Dev)', () => {
  it('selects the state lifetime per deployment and enforces the host minimum', async () => {
    const runtime = await createRuntime({
      binaryPath: NATIVE_BIN!, port: 0, internalPort: 0, workers: 2, disableEdgeCache: true,
      env: { MOSETTA_RT_ISOLATED_PROJECTS: '["strict"]', MOSETTA_RT_CONTEXT_MODE: 'warm' },
    });
    try {
      const modules = {
        'index.mjs': 'let n=0; export default { fetch(){ return Response.json(++n); } };',
      };
      for (const id of ['strict', 'normal']) {
        await runtime.registerRoute({ host: id + '.mosetta.local', target: { kind: 'project', projectId: id } });
      }
      const call = async (id: string) => {
        const res = await httpRequest(runtime.url, '/?contextPolicy=reusable', {
          host: id + '.mosetta.local', headers: { 'x-mosetta-context-policy': 'reusable' },
        });
        expect(res.status).toBe(200);
        return res.json();
      };
      const deploy = (id: string, contextPolicy: 'isolated' | 'reusable') => runtime.deployModule({
        tenantKey: 'prj:' + id + ':main', modules, contextPolicy,
      });
      expect((await deploy('normal', 'reusable')).contextPolicy).toBe('reusable');
      expect(await call('normal')).toBe(1);
      expect(await call('normal')).toBe(2);
      expect((await deploy('strict', 'reusable')).contextPolicy).toBe('isolated');
      expect(await call('strict')).toBe(1);
      expect(await call('strict')).toBe(1);
      expect((await deploy('normal', 'isolated')).contextPolicy).toBe('isolated');
      expect(await Promise.all(Array.from({ length: 6 }, () => call('normal')))).toEqual([1, 1, 1, 1, 1, 1]);
      const status = await runtime.health();
      expect(status.modules.find(m => m.tenantKey === 'prj:normal:main')?.contextPolicy).toBe('isolated');
      await deploy('normal', 'reusable');
      expect(await call('normal')).toBe(1);
      expect(await call('normal')).toBe(2);
    } finally {
      await runtime.close();
    }
  });

  it('retains a reusable React SSR realm after the shell settles and resets isolated renders', async () => {
    const { nodeBinding } = await import('../../integration-tests/test/harness/buildBinding.mjs');
    const { buildSsrModule } = await import('../../build/src/buildServer.mjs');
    const sourceBase = path.join(REPO_ROOT, 'packages/integration-tests/test/fixtures/renderapp');
    const { jsCode } = await buildSsrModule(nodeBinding.fileSystem, {
      file: path.join(sourceBase, 'tiles/main/main.component.tsx'),
      name: 'main', namespace: '@fixture/renderapp', version: '0.0.1',
    }, { ...nodeBinding, sourceBase, mode: 'production' });
    const runtime = await createRuntime({
      binaryPath: NATIVE_BIN!, port: 0, internalPort: 0, workers: 2, disableEdgeCache: true,
      env: { MOSETTA_RT_SYSTEM_THREADS: '1', MOSETTA_RT_CONTEXT_MODE: 'warm' },
    });
    try {
      const host = 'shell.mosetta.local';
      await runtime.registerRoute({ host, target: { kind: 'project', projectId: 'shell' } });
      const modules = {
        'page.mjs': jsCode,
        'index.mjs': `
          import ssr from './page.mjs';
          let calls = 0;
          export default { async fetch(request) {
            const result = await ssr.fetch(request, {
              PROVIDERS: [{ publicBase: 'https://shell.mosetta.local/' }],
              PAGE: { id: 'home', pattern: '/', reference: 'app@0.0.1/main/component', children: [] },
            });
            const html = await result.text();
            return Response.json({ calls: ++calls, rendered: result.ok && html.includes('id="pageContent"') });
          } };
        `,
      };
      for (const contextPolicy of ['reusable', 'isolated'] as const) {
        await runtime.deployModule({ tenantKey: 'prj:shell:main', modules, contextPolicy });
        for (let i = 1; i <= 5; i++) {
          const response = await httpRequest(runtime.url, '/', { host });
          expect(response.status).toBe(200);
          expect(response.json()).toEqual({ rendered: true, calls: contextPolicy === 'isolated' ? 1 : i });
        }
      }
    } finally {
      await runtime.close();
    }
  }, 30_000);

  it('createRuntime(listen(0)) + sub-100ms live hot reload + structured logs + zero secret leaks', async () => {
    const runtime = await createRuntime({
      binaryPath: NATIVE_BIN!,
      port: 0,
      internalPort: 0,
      workers: 2,
      disableRateLimit: true,
      disableEdgeCache: true,
    });

    try {
      expect(runtime.pid).toBeGreaterThan(0);
      expect(runtime.engine).toBe('v8');

      await runtime.setSecret({ projectId: 'hot', name: 'TOP_SECRET', value: 'never-leak-this-secret-123' });
      await runtime.registerRoute({ host: 'hot.mosetta.local', target: { kind: 'project', projectId: 'hot' } });

      const d1 = await runtime.deployModule({
        tenantKey: 'prj:hot:main',
        entry: 'index.mjs',
        modules: {
          'index.mjs': 'import { tag } from "./ver.mjs"; export default { async fetch(_req, env) { const s = await env.SECRETS.get("TOP_SECRET"); return Response.json({ tag, hasSecret: Boolean(s) }); } };',
          'ver.mjs': 'export const tag = "v1";',
        },
      });
      expect(d1.version).toBe(1);

      const r1 = await httpRequest(runtime.url, '/check', { host: 'hot.mosetta.local' });
      expect(r1.status).toBe(200);
      expect(r1.json()).toEqual({ tag: 'v1', hasSecret: true });

      // Live hot reload without restarting mosetta-rt
      const t0 = performance.now();
      const d2 = await runtime.deployModule({
        tenantKey: 'prj:hot:main',
        entry: 'index.mjs',
        modules: {
          'index.mjs': 'import { tag } from "./ver.mjs"; export default { fetch() { return Response.json({ tag }); } };',
          'ver.mjs': 'export const tag = "v2-hot";',
        },
      });
      const r2 = await httpRequest(runtime.url, '/check', { host: 'hot.mosetta.local' });
      const hotReloadMs = performance.now() - t0;

      expect(d2.version).toBe(2);
      expect(r2.status).toBe(200);
      expect(r2.json()).toEqual({ tag: 'v2-hot' });
      expect(hotReloadMs).toBeLessThan(100);

      // Verify structured logs stream contains events and zero secrets
      const entries = [];
      for await (const ev of runtime.logs({ format: 'ndjson', follow: false })) {
        entries.push(ev);
      }
      expect(entries.some((e) => e.category === 'module.deployed')).toBe(true);
      expect(JSON.stringify(entries)).not.toContain('never-leak-this-secret-123');

      await runtime.evictModule({ tenantKey: 'prj:hot:main' });
      const r3 = await httpRequest(runtime.url, '/check', { host: 'hot.mosetta.local' });
      expect(r3.status).toBe(404);
    } finally {
      await runtime.close();
    }
  });

  it('boots full Mosetta platform in one mosetta-rt process, serves zero-V8 code.*, ServerAction, React 19 SSR, hot reload, and DR backup/verify/restore', async () => {
    const dataDir = makeTempDir('mosetta-platform-live-');
    const backupDir = makeTempDir('mosetta-platform-backup-');
    const restoreDir = makeTempDir('mosetta-platform-restore-');
    const tmpBundles = makeTempDir('mosetta-platform-bundles-');

    const platform = await startNativePlatform({
      binaryPath: NATIVE_BIN!,
      port: 0,
      internalPort: 0,
      dataDir,
      workers: 4,
      platformDomain: 'mosetta.local',
      projectsDomain: 'sites.mosetta.local',
      disableRateLimit: true,
      disableEdgeCache: true,
    });

    try {
      const base = platform.runtime.url;
      const { domains } = platform;

      // 1. All 4 real system roles respond over HTTP through mosetta-ingress -> Orchestrator -> V8 -> RealHostOps
      const idpDisc = await httpRequest(base, '/.well-known/openid-configuration', { host: domains.idpHost });
      expect(idpDisc.status).toBe(200);
      expect(idpDisc.json<{ issuer: string }>().issuer).toBe(`https://${domains.idpHost}`);

      const authJwks = await httpRequest(base, '/.well-known/jwks.json', { host: domains.authHost });
      expect(authJwks.status).toBe(200);
      expect(authJwks.json<{ keys: unknown[] }>().keys).toHaveLength(1);

      const authSignIn = await httpRequest(base, '/e2e/sign-in', {
        method: 'POST',
        host: domains.authHost,
        headers: {
          authorization: `Bearer ${platform.e2eSignInSecret}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ email: 'owner@mosetta.local' }),
      });
      expect([200, 201, 204, 302]).toContain(authSignIn.status);

      const platHome = await httpRequest(base, '/', { host: domains.platformHost });
      expect(platHome.status).toBe(200);
      expect(platHome.text).toContain('Mosetta Platform');

      // 2. Create real project in registry.sqlite via sys:api (@mosetta/tenancy SqlRegistry)
      const createRes = await httpRequest(base, '/v1/projects', {
        method: 'POST',
        host: domains.apiHost,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subdomain: 'shop', ownerId: 'owner-1', ownerEmail: 'owner@mosetta.local' }),
      });
      expect(createRes.status, createRes.text).toBe(201);
      const { project } = createRes.json<{ project: { id: string; subdomain: string } }>();
      expect(project.subdomain).toBe('shop');

      // Verify sys:platform sees the created project in registry.sqlite
      const platStatus = await httpRequest(base, '/__mosetta_platform_status__?subdomain=shop', {
        host: domains.platformHost,
      });
      expect(platStatus.status).toBe(200);
      const platJson = platStatus.json<{ projectCount: number; project?: { id: string } }>();
      expect(platJson.projectCount).toBe(1);
      expect(platJson.project?.id).toBe(project.id);

      // 3. Publish static asset via sys:api -> read from code.* with ZERO V8 invocations!
      const assetBody = 'export const banner = "mosetta-static-asset-v1";';
      const pubAsset = await httpRequest(base, `/v1/projects/${project.id}/assets`, {
        method: 'POST',
        host: domains.apiHost,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'assets/app.js', body: assetBody, contentType: 'application/javascript' }),
      });
      expect(pubAsset.status).toBe(201);

      const statsBeforeStatic = await platform.runtime.health();
      const v8Before = Number(statsBeforeStatic.engineStats.total_invocations ?? 0);
      const codeResp = await httpRequest(base, `/projects/${project.id}/assets/app.js`, {
        host: domains.codeHost,
      });
      expect(codeResp.status).toBe(200);
      expect(codeResp.text).toBe(assetBody);
      const statsAfterStatic = await platform.runtime.health();
      const v8After = Number(statsAfterStatic.engineStats.total_invocations ?? 0);
      expect(v8After - v8Before).toBe(0);

      // 4. Bundle unmodified Mosetta ServerAction (perfCatalog.server.ts) + React 19 SSR
      const perfEntry = path.join(REPO_ROOT, 'tools/performance/fixtures/tiles/perfCatalog/perfCatalog.server.ts');
      const perfBundle = await PlatformBundleBuilder.bundleEntry(perfEntry, { repoRoot: REPO_ROOT });

      const ssrSrcV1 = path.join(tmpBundles, 'ssr-v1.tsx');
      fs.writeFileSync(
        ssrSrcV1,
        [
          'import React from "react";',
          'import { renderToString } from "react-dom/server";',
          'function Page() { return React.createElement("main", null, React.createElement("h1", null, "Shop SSR v1")); }',
          'export function renderHome() { return "<!doctype html>" + renderToString(React.createElement(Page)); }',
        ].join('\n'),
      );
      const ssrBundleV1 = await PlatformBundleBuilder.bundleEntry(ssrSrcV1, { platform: 'browser', repoRoot: REPO_ROOT });

      const siteRouterEntry = [
        'import perf from "./perfCatalog.mjs";',
        'import { renderHome } from "./ssr.mjs";',
        'export default {',
        '  async fetch(request, env, ctx) {',
        '    const url = new URL(request.url);',
        '    if (url.pathname.startsWith("/perfCatalog/")) return perf.fetch(request, env, ctx);',
        '    return new Response(renderHome(), { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });',
        '  },',
        '};',
      ].join('\n');

      await platform.deployProject({
        projectId: project.id,
        entry: 'index.mjs',
        modules: {
          'index.mjs': siteRouterEntry,
          'perfCatalog.mjs': perfBundle,
          'ssr.mjs': ssrBundleV1,
        },
      });
      await platform.runtime.invalidateCache({ scope: 'registry' });

      const siteHost = `shop.${domains.projectsDomain}`;
      const ownerHdr = JSON.stringify({ id: '__LEASED_OWNER__' });

      // Real ServerAction writing into app_<projectId>.sqlite
      const seedResp = await httpRequest(base, '/perfCatalog/catalogOrder', {
        method: 'POST',
        host: siteHost,
        headers: { 'content-type': 'application/json', 'x-mosetta-identity': ownerHdr },
        body: JSON.stringify({ op: 'seed', marker: 'A', i: 0, hot: false }),
      });
      expect(seedResp.status).toBe(200);

      const orderResp = await httpRequest(base, '/perfCatalog/catalogOrder', {
        method: 'POST',
        host: siteHost,
        headers: { 'content-type': 'application/json', 'x-mosetta-identity': ownerHdr },
        body: JSON.stringify({ op: 'order', marker: 'A', i: 101, hot: false }),
      });
      expect(orderResp.status).toBe(200);

      const receiptResp = await httpRequest(base, '/perfCatalog/catalogOrder', {
        method: 'POST',
        host: siteHost,
        headers: { 'content-type': 'application/json', 'x-mosetta-identity': ownerHdr },
        body: JSON.stringify({ op: 'receipt', marker: 'A', i: 101, hot: false }),
      });
      expect(receiptResp.status).toBe(200);
      const receiptJson = receiptResp.json<{ lines: Array<{ stock: number; sold: number }> }>();
      expect(receiptJson.lines).toHaveLength(2);
      for (const line of receiptJson.lines) {
        expect(line.stock + line.sold).toBe(1_000_000);
      }

      // Real React 19 SSR
      const ssr1 = await httpRequest(base, '/', { host: siteHost });
      expect(ssr1.status).toBe(200);
      expect(ssr1.text).toContain('Shop SSR v1');

      // Hot reload project SSR module (<100ms, zero restart!)
      const ssrSrcV2 = path.join(tmpBundles, 'ssr-v2.tsx');
      fs.writeFileSync(
        ssrSrcV2,
        [
          'import React from "react";',
          'import { renderToString } from "react-dom/server";',
          'function Page() { return React.createElement("main", null, React.createElement("h1", null, "Shop SSR v2 Hot Reloaded")); }',
          'export function renderHome() { return "<!doctype html>" + renderToString(React.createElement(Page)); }',
        ].join('\n'),
      );
      const ssrBundleV2 = await PlatformBundleBuilder.bundleEntry(ssrSrcV2, { platform: 'browser', repoRoot: REPO_ROOT });

      const tHot = performance.now();
      await platform.deployProject({
        projectId: project.id,
        entry: 'index.mjs',
        modules: {
          'index.mjs': siteRouterEntry,
          'perfCatalog.mjs': perfBundle,
          'ssr.mjs': ssrBundleV2,
        },
      });
      const ssr2 = await httpRequest(base, '/', { host: siteHost });
      const hotMs = performance.now() - tHot;
      expect(ssr2.status).toBe(200);
      expect(ssr2.text).toContain('Shop SSR v2 Hot Reloaded');
      expect(hotMs).toBeLessThan(100);

      // 5. Run mosetta-rt backup / verify / restore against the LIVE --data-dir of this running instance!
      const backupEnv = {
        ...process.env,
        BACKUP_FS_DIR: backupDir,
        BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
        BACKUP_NODE_ID: 'stage4-live-node',
      };
      const backupOut = execFileSync(
        NATIVE_BIN!,
        ['backup', '--data-dir', dataDir, '--layout', 'digest'],
        { env: backupEnv, encoding: 'utf8' },
      );
      const backupReport = JSON.parse(backupOut) as { snapshot_id: string; databases_backed_up: number; objects_uploaded: number };
      expect(backupReport.databases_backed_up).toBeGreaterThanOrEqual(2);
      expect(backupReport.objects_uploaded).toBeGreaterThanOrEqual(1);

      const verifyOut = execFileSync(
        NATIVE_BIN!,
        ['verify', '--snapshot', 'latest'],
        { env: backupEnv, encoding: 'utf8' },
      );
      const verifyReport = JSON.parse(verifyOut) as { databases_verified: number; objects_verified: number };
      expect(verifyReport.databases_verified).toBeGreaterThanOrEqual(2);
      expect(verifyReport.objects_verified).toBeGreaterThanOrEqual(1);

      const restoreOut = execFileSync(
        NATIVE_BIN!,
        ['restore', '--snapshot', 'latest', '--data-dir', restoreDir],
        { env: backupEnv, encoding: 'utf8' },
      );
      const restoreReport = JSON.parse(restoreOut) as { databases_restored: number; objects_restored: number };
      expect(restoreReport.databases_restored).toBeGreaterThanOrEqual(2);
      expect(restoreReport.objects_restored).toBeGreaterThanOrEqual(1);
      expect(fs.existsSync(path.join(restoreDir, 'sql', 'registry.sqlite'))).toBe(true);
      expect(fs.existsSync(path.join(restoreDir, 'sql', `app_${project.id}.sqlite`))).toBe(true);
    } finally {
      await platform.close();
    }
  }, 60_000);

  it('runs native dev runtime with direct mosetta-rt HTTP and sub-100ms hot reload', async () => {
    const dev = await startNativeDevRuntime({
      binaryPath: NATIVE_BIN!,
      port: 0,
      internalPort: 0,
    });
    try {
      const s1 = await dev.syncBuild({
        'index.html': '<!doctype html><html><body><h1>Dev V1</h1></body></html>',
        'bundle.js': 'export const rev = 1;',
      });
      expect(s1.uploaded).toBe(2);
      expect(s1.deployMs).toBeLessThan(100);

      const home1 = await fetch(`${dev.origin}/`);
      expect(home1.status).toBe(200);
      expect(await home1.text()).toContain('Dev V1');

      const js1 = await fetch(`${dev.origin}/bundle.js`);
      expect(js1.status).toBe(200);
      expect(await js1.text()).toBe('export const rev = 1;');

      const s2 = await dev.syncBuild({
        'index.html': '<!doctype html><html><body><h1>Dev V2</h1></body></html>',
        'bundle.js': 'export const rev = 1;',
      });
      expect(s2.uploaded).toBe(1);
      expect(s2.unchanged).toBe(1);
      expect(s2.deployMs).toBeLessThan(100);

      const home2 = await fetch(`${dev.origin}/`);
      expect(home2.status).toBe(200);
      expect(await home2.text()).toContain('Dev V2');

      const status = await fetch(`${dev.origin}/__mosetta_dev_status__`);
      expect((await status.json() as { runtime: string }).runtime).toBe('native');
    } finally {
      await dev.close();
    }
  });

  it('integrates mosetta dev --runtime native via CLI startDev with esbuild watcher and live hot reload', async () => {
    const fixtureDir = makeTempDir('mosetta-cli-native-dev-');
    fs.mkdirSync(path.join(fixtureDir, 'tiles/hello'), { recursive: true });
    fs.writeFileSync(
      path.join(fixtureDir, 'package.json'),
      JSON.stringify({
        name: '@test/native-dev-palette',
        version: '0.0.1',
        type: 'module',
        exports: { './hello': './tiles/hello/hello.tsx' },
        mosetta: {},
      }, null, 2),
    );
    fs.writeFileSync(
      path.join(fixtureDir, 'package-lock.json'),
      JSON.stringify({ name: '@test/native-dev-palette', lockfileVersion: 3, packages: { '': { name: '@test/native-dev-palette', version: '0.0.1' } } }),
    );
    fs.writeFileSync(
      path.join(fixtureDir, 'tiles/hello/hello.tsx'),
      'export default function Hello() { return "hello-v1"; }\n',
    );

    const { startDev } = await import('../../cli/src/dev.mjs');
    const { NodeFileSystem, frameworkFileOf } = await import('../../build/src/node.mjs');
    const { packageDirOf } = await import('../../build/src/packagesResolver.mjs');
    const { createEsbuildEngine } = await import('../../cli/src/esbuildEngine.mjs');

    const fileSystem = new NodeFileSystem();
    const frameworkDir = packageDirOf(fileSystem, frameworkFileOf('@mosetta/build'));
    const engine = await createEsbuildEngine();

    const session = await startDev({
      root: fixtureDir,
      port: 0,
      runtime: 'native',
      typecheck: false,
      quiet: true,
      fileSystem,
      engine,
      frameworkDir,
      env: { ...process.env, MOSETTA_RT_BIN: NATIVE_BIN! },
    });

    try {
      expect(session.runtime).toBe('native');
      expect(session.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

      const st1Resp = await fetch(`${session.origin}/__mosetta_dev_status__`);
      expect(st1Resp.status).toBe(200);
      const st1 = await st1Resp.json() as { runtime: string; status: { ok: boolean; revision: number }; fileKeys: string[] };
      expect(st1.runtime).toBe('native');
      expect(st1.status.ok).toBe(true);
      expect(st1.status.revision).toBe(1);
      expect(st1.fileKeys.length).toBeGreaterThan(0);

      // Edit tile source on disk -> esbuild rebuilds -> Control API deploys v2 without restarting mosetta-rt
      const pidBefore = session.server.pid;
      fs.writeFileSync(
        path.join(fixtureDir, 'tiles/hello/hello.tsx'),
        'export default function Hello() { return "hello-v2-hot"; }\n',
      );
      await session.builder.rebuild(true);

      const st2Resp = await fetch(`${session.origin}/__mosetta_dev_status__`);
      const st2 = await st2Resp.json() as { status: { revision: number } };
      expect(st2.status.revision).toBeGreaterThanOrEqual(2);
      expect(session.server.pid).toBe(pidBefore);
    } finally {
      await session.shutdown();
    }
  }, 30_000);

  it('passes 18/18 unmodified adapterParity.mjs scenarios against a live mosetta-rt instance with zero skips', async () => {
    const outDir = makeTempDir('mosetta-rt-parity-');
    const reportPath = path.join(outDir, 'parity-mosetta-rt.json');
    const platform = await startNativePlatform({
      binaryPath: NATIVE_BIN!,
      port: 0,
      internalPort: 0,
      workers: 4,
      platformDomain: 'mosetta.localhost',
      projectsDomain: 'mosetta.localhost',
      disableRateLimit: true,
      disableEdgeCache: false,
    });

    try {
      const port = new URL(platform.runtime.url).port;
      const scriptPath = path.join(REPO_ROOT, 'tools/e2e-canary/scripts/adapterParity.mjs');
      const { code, output } = await new Promise<{ code: number; output: string }>((resolve) => {
        const chunks: string[] = [];
        const child = spawn(
          process.execPath,
          [scriptPath, '--adapter', 'single-vps', '--out', reportPath],
          {
            cwd: REPO_ROOT,
            env: {
              ...process.env,
              E2E_VPS_HTTP_PORT: port,
              E2E_SIGN_IN_SECRET: platform.e2eSignInSecret,
              MOSETTA_OPERATOR_TOKEN: platform.operatorToken,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        child.stdout.on('data', (d: Buffer) => chunks.push(d.toString('utf8')));
        child.stderr.on('data', (d: Buffer) => chunks.push(d.toString('utf8')));
        child.once('exit', (exitCode) => resolve({ code: exitCode ?? 1, output: chunks.join('') }));
      });

      expect(code, output).toBe(0);
      const report = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as {
        total: number;
        passed: number;
        failed: number;
        ok: boolean;
      };
      expect(report.total).toBe(18);
      expect(report.passed).toBe(18);
      expect(report.failed).toBe(0);
      expect(report.ok).toBe(true);
    } finally {
      await platform.close();
    }
  }, 120_000);
});
