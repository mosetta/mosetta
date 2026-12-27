import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { REGISTRY_MIGRATIONS } from '@mosetta/tenancy';
import { afterAll, describe, expect, it } from 'vitest';
import { PlatformBundleBuilder } from '../src/platform/platformBundles';

function sriOf(code: string): string {
  return `sha256-${crypto.createHash('sha256').update(code, 'utf8').digest('base64')}`;
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(THIS_DIR, '..');

function resolveRtBinary(): string | null {
  const candidates = [
    process.env.MOSETTA_RT_BIN,
    path.join(PKG_ROOT, 'native', 'target', 'release', process.platform === 'win32' ? 'mosetta-rt.exe' : 'mosetta-rt'),
    path.join(PKG_ROOT, 'native', 'target', 'debug', process.platform === 'win32' ? 'mosetta-rt.exe' : 'mosetta-rt'),
  ].filter((c): c is string => Boolean(c));
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

interface IHttpResult {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly text: string;
  readonly peerAltName?: string;
}

function httpsRequest(
  port: number,
  host: string,
  reqPath: string,
  extraHeaders: Record<string, string> = {},
): Promise<IHttpResult> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port,
        servername: host,
        path: reqPath,
        method: 'GET',
        rejectUnauthorized: false,
        headers: { host, ...extraHeaders },
      },
      (res) => {
        const sock = res.socket as import('node:tls').TLSSocket;
        const peerAltName = sock.getPeerCertificate?.()?.subjectaltname;
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
            peerAltName,
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function httpRequest(port: number, host: string, reqPath: string): Promise<IHttpResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: reqPath, method: 'GET', headers: { host } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function httpPostJson(port: number, reqPath: string, body: unknown, token: string): Promise<IHttpResult> {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(payload.byteLength),
          authorization: `Bearer ${token}`,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

async function generateSigningKeySet(): Promise<{ readonly kid: string; readonly keysJson: string }> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const kid = 'rt-real-e2e-k1';
  return {
    kid,
    keysJson: JSON.stringify({ keys: [{ ...privateJwk, kid, alg: 'ES256', use: 'sig' }] }),
  };
}

function seedRegistryAndAppDb(sqlDir: string): void {
  fs.mkdirSync(sqlDir, { recursive: true });
  const regDb = new DatabaseSync(path.join(sqlDir, 'registry.sqlite'));
  regDb.exec('PRAGMA journal_mode = WAL;');
  for (const migration of REGISTRY_MIGRATIONS) {
    regDb.exec(migration.sql);
  }
  const now = new Date().toISOString();
  const insert = regDb.prepare(
    `INSERT INTO projects (id, subdomain, status, mode, storage_prefix, created_at, ready)
     VALUES (?, ?, 'active', 'shared', ?, ?, 1)`,
  );
  insert.run('proj-platform', 'platform', 'projects/proj-platform/', now);
  insert.run('proj-landing', 'landing', 'projects/proj-landing/', now);
  insert.run('proj-docs', 'docs', 'projects/proj-docs/', now);
  regDb.close();

  // Seed per-project business SQL DB for `docs` under canonical normalized filename `app_proj-docs.sqlite`
  const docsDb = new DatabaseSync(path.join(sqlDir, 'app_proj-docs.sqlite'));
  docsDb.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE docs_articles (id INTEGER PRIMARY KEY, title TEXT NOT NULL);
    INSERT INTO docs_articles (id, title) VALUES (1, 'Zero-Caddy Mosetta Runtime');
  `);
  docsDb.close();
}

async function seedRealPlatformSite(
  intPort: number,
  controlToken: string,
  opts: {
    readonly projectId: string;
    readonly subdomain: string;
    readonly title: string;
    readonly queryDocsDb?: boolean;
    readonly includeWorkbench?: boolean;
  },
): Promise<void> {
  const ver = '1.0.0';
  const put = async (bucket: string, key: string, body: string, contentType = 'application/json') => {
    const res = await httpPostJson(
      intPort,
      '/__mosetta_rt_control__/storage/put',
      { bucket, key, body, contentType },
      controlToken,
    );
    expect(res.status, `storage/put ${bucket}/${key}: ${res.text}`).toBe(200);
  };

  const ssrId = `@mosetta/editor@${ver}/page/ssr`;
  // Realistic platform SSR engine: reads the current project's page document through the granted
  // `IStoreCapability` (`STORE_*` hydrated via `/__mosetta_rt_cap__/store`) AND optionally queries
  // the project's normalized SQLite DB via `env.DATABASE` (`IDatabaseRpc`).
  const ssrCode = `export default {
    async fetch(req, env) {
      const u = new URL(req.url);
      let title = 'unknown';
      const contentStore = env.STORE_2 || env.STORE_0;
      if (contentStore && typeof contentStore.get === 'function') {
        const docRes = await contentStore.get('pages/home/versions/1.json');
        if (docRes && docRes.ok) {
          const doc = await docRes.json();
          title = String(doc?.settings?.title ?? title);
        }
      }
      let article = '';
      if (env.DATABASE && u.hostname.startsWith('docs.')) {
        const q = await env.DATABASE.query('SELECT title FROM docs_articles WHERE id = 1', []);
        article = String(q.rows?.[0]?.[0] ?? 'missing');
      }
      return new Response(
        '<!doctype html><html><head><title>' + title + '</title></head><body><h1>' + title + '</h1><p data-host="' + u.hostname + '" data-db="' + article + '">' + article + '</p></body></html>',
        { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
      );
    },
  };`;

  const ssrIntegrity = sriOf(ssrCode);
  const ssrFile = `@mosetta/editor@${ver}/page/page.ssr.mjs`;
  const compCode = 'export default function factory(_req, exports) { exports.Component = () => null; }';
  const compIntegrity = sriOf(compCode);
  const compFile = `@mosetta/editor@${ver}/page/page.component.mjs`;
  const scriptCode = 'export default function boot() {}';
  const scriptIntegrity = sriOf(scriptCode);
  const scriptFile = `@mosetta/editor@${ver}/page/page.script.mjs`;

  // Shared platform palette artifacts live under `projects/platform/`
  const pubPrefix = `projects/${opts.subdomain}/`;
  const privPrefix = `projects/${opts.subdomain}/`;
  await put('code', `${pubPrefix}${compFile}`, compCode, 'application/javascript');
  await put('code', `${pubPrefix}${scriptFile}`, scriptCode, 'application/javascript');
  await put('code-private', `${privPrefix}${ssrFile}`, ssrCode, 'application/javascript');

  const pubManifest = JSON.stringify({
    version: 1,
    pkg: '@mosetta/editor',
    release: ver,
    entities: [
      {
        id: `@mosetta/editor@${ver}/page/component`,
        reference: { namespace: '@mosetta/editor', name: 'page', version: ver, type: 'component' },
        file: compFile,
        integrity: compIntegrity,
        assets: [],
        dependencies: [],
      },
      {
        id: `@mosetta/editor@${ver}/page/script`,
        reference: { namespace: '@mosetta/editor', name: 'page', version: ver, type: 'script' },
        file: scriptFile,
        integrity: scriptIntegrity,
        assets: [],
        dependencies: [],
      },
    ],
  });
  const privManifest = JSON.stringify({
    version: 1,
    pkg: '@mosetta/editor',
    release: ver,
    entities: [
      {
        id: ssrId,
        reference: { namespace: '@mosetta/editor', name: 'page', version: ver, type: 'ssr' },
        file: ssrFile,
        integrity: ssrIntegrity,
        assets: [],
        dependencies: [],
      },
    ],
  });
  const indexJson = JSON.stringify({
    version: 1,
    palettes: { '@mosetta/editor': { latest: ver, versions: [ver] } },
  });

  await put('code', `${pubPrefix}@mosetta/editor@${ver}/manifest.json`, pubManifest);
  await put('code-private', `${privPrefix}@mosetta/editor@${ver}/manifest.json`, privManifest);
  await put('code', `${pubPrefix}index.json`, indexJson);
  await put('code-private', `${privPrefix}index.json`, indexJson);

  // Content store (`projects` bucket under `projects/<projectId>/`)
  const contentPrefix = `projects/${opts.projectId}/`;
  const homeBlob = 'pages/home/versions/1.json';
  await put(
    'projects',
    `${contentPrefix}${homeBlob}`,
    JSON.stringify({
      id: 'home',
      ssr: true,
      reference: `@mosetta/editor@${ver}/page`,
      pattern: '/',
      settings: { title: opts.title },
      children: [],
    }),
  );

  const routes: Array<Record<string, unknown>> = [
    { pattern: '/', name: 'home', rev: 1, blob: homeBlob },
  ];
  const rootPages: Record<string, unknown> = {
    home: { root: `@mosetta/editor@${ver}/page`, refs: [`@mosetta/editor@${ver}/page`] },
  };

  if (opts.includeWorkbench) {
    const wbBlob = 'pages/workbench/versions/1.json';
    await put(
      'projects',
      `${contentPrefix}${wbBlob}`,
      JSON.stringify({
        id: 'workbench',
        ssr: true,
        private: true,
        reference: `@mosetta/editor@${ver}/page`,
        pattern: '/workbench',
        settings: { title: `${opts.title} Workbench` },
        children: [],
      }),
    );
    routes.push({ pattern: '/workbench', name: 'workbench', rev: 1, blob: wbBlob, private: true });
    rootPages.workbench = { root: `@mosetta/editor@${ver}/page`, refs: [`@mosetta/editor@${ver}/page`], private: true };
  }

  await put(
    'projects',
    `${contentPrefix}manifest.json`,
    JSON.stringify({
      version: 1,
      revision: 1,
      generation: `gen-${opts.projectId}-1`,
      config: { namespace: `@${opts.subdomain}/site` },
      icon: null,
      routes,
      gone: [],
      prefabs: {},
      roots: { v: 1, pages: rootPages, prefabs: {} },
    }),
  );
}

const HAS_RT_BIN = Boolean(resolveRtBinary());

describe.skipIf(!HAS_RT_BIN)('PM-0165 real production bundles + no-Caddy HTTPS/ACME + upstream proxy E2E', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-pm0165-real-e2e-'));
  let mockIdpServer: http.Server | null = null;
  let rtProc: ReturnType<typeof spawn> | null = null;
  let intPort = 0;
  let controlToken = '';

  afterAll(async () => {
    if (rtProc && intPort && controlToken) {
      await httpPostJson(intPort, '/__mosetta_rt_control__/shutdown', {}, controlToken).catch(() => undefined);
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          rtProc?.kill('SIGKILL');
          resolve();
        }, 3000);
        rtProc?.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    if (mockIdpServer) {
      await new Promise<void>((resolve) => mockIdpServer!.close(() => resolve()));
    }
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('auto-loads real platform/api/auth bundles, serves FactoryGate SSR + /workbench 302 + upstream idp proxy over ACME HTTPS with 0 V8 for code.*', async () => {
    const rtBin = resolveRtBinary();
    expect(rtBin, 'mosetta-rt binary must be built').toBeTruthy();

    // 1. Build real production bundles (`platform.mjs`, `api.mjs`, `auth.mjs`, `bundles-manifest.json`, `manifest.json`)
    const bundlesDir = path.join(workDir, 'bundles');
    const built = await PlatformBundleBuilder.buildProductionBundles(bundlesDir);
    expect(built.files).toEqual(['bundles-manifest.json', 'manifest.json', 'platform.mjs', 'api.mjs', 'auth.mjs']);
    expect(built.manifest.files['platform.mjs']?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(built.manifest.files['api.mjs']?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(built.manifest.files['auth.mjs']?.sha256).toMatch(/^[a-f0-9]{64}$/);

    // 2. Start mock Pocket ID HTTP upstream (`idp.mosetta.link` -> `http://127.0.0.1:<port>`)
    mockIdpServer = http.createServer((req, res) => {
      if (req.url === '/.well-known/openid-configuration') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'set-cookie': 'pocket_id_session=abc123; Path=/; HttpOnly; SameSite=Lax',
        });
        res.end(JSON.stringify({
          issuer: 'https://idp.mosetta.link',
          authorization_endpoint: 'https://idp.mosetta.link/authorize',
          token_endpoint: 'https://idp.mosetta.link/api/oidc/token',
          jwks_uri: 'https://idp.mosetta.link/.well-known/jwks.json',
          seenHost: req.headers.host,
          seenProto: req.headers['x-forwarded-proto'],
        }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise<void>((resolve) => mockIdpServer!.listen(0, '127.0.0.1', resolve));
    const mockIdpPort = (mockIdpServer.address() as { port: number }).port;

    // 3. Seed registry.sqlite + normalized app_proj-docs.sqlite
    const sqlDir = path.join(workDir, 'sql');
    const storageDir = path.join(workDir, 'storage');
    const certsDir = path.join(workDir, 'certs');
    seedRegistryAndAppDb(sqlDir);

    const { kid, keysJson } = await generateSigningKeySet();
    controlToken = crypto.randomBytes(24).toString('hex');
    const secretsKey = crypto.randomBytes(32).toString('base64');
    const internalSecret = crypto.randomBytes(32).toString('hex');
    const previewKey = crypto.randomBytes(32).toString('hex');

    // 4. Launch standalone `mosetta-rt serve --bundles-dir <bundlesDir>` with ACME Local CA + upstream routes
    rtProc = spawn(
      rtBin!,
      [
        'serve',
        '--role', 'primary',
        '--public', '127.0.0.1:0',
        '--https', '127.0.0.1:0',
        '--http-redirect', '127.0.0.1:0',
        '--internal', '127.0.0.1:0',
        '--sql-dir', sqlDir,
        '--storage-dir', storageDir,
        '--bundles-dir', bundlesDir,
        '--platform-domain', 'mosetta.link',
        '--projects-domain', 'mosetta.link',
        '--workers', '4',
        '--disable-rate-limit',
        '--announce-json',
      ],
      {
        env: {
          ...process.env,
          MOSETTA_RT_CONTROL_TOKEN: controlToken,
          MOSETTA_CERTS_DIR: certsDir,
          ACME_MODE: 'local-ca',
          MOSETTA_UPSTREAM_ROUTES: `idp.mosetta.link=http://127.0.0.1:${mockIdpPort}`,
          PUBLIC_SCHEME: 'https',
          PLATFORM_DOMAIN: 'mosetta.link',
          PROJECTS_DOMAIN: 'mosetta.link',
          IDENTITY_ISSUER: 'https://auth.mosetta.link',
          IDENTITY_AUDIENCE: 'mosetta',
          IDENTITY_SIGNING_KEYS: keysJson,
          IDENTITY_ACTIVE_KID: kid,
          IDENTITY_INTERNAL_SECRET: internalSecret,
          PLATFORM_INTERNAL_SECRET: internalSecret,
          SECRETS_KEY: secretsKey,
          PREVIEW_SIGNING_KEY: previewKey,
          COOKIE_SIGNING_KEY: previewKey,
          OIDC_ISSUER: 'https://idp.mosetta.link',
          OIDC_CLIENT_ID: 'mosetta-stage',
          OIDC_CLIENT_SECRET: 'mosetta-stage-secret',
          CABINET_PROJECT: 'proj-platform',
          EDIT_PAGES: '/workbench',
          S3_BUCKET_CODE: 'code',
          S3_BUCKET_CODE_PRIVATE: 'code-private',
          S3_BUCKET_CDN: 'cdn',
          S3_BUCKET_PROJECTS: 'projects',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let stderr = '';
    rtProc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    const ready = await new Promise<{
      readonly httpAddr: string;
      readonly httpsAddr: string;
      readonly httpRedirectAddr: string;
      readonly internalAddr: string;
      readonly startupBundlesLoaded: number;
    }>((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error(`mosetta-rt startup timeout: ${stderr}`)), 20_000);
      rtProc!.stdout?.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        for (const line of buf.split('\n')) {
          const trimmed = line.trim();
          if (trimmed.startsWith('{')) {
            const parsed = JSON.parse(trimmed) as { event?: string };
            if (parsed.event === 'ready') {
              clearTimeout(timer);
              resolve(parsed as never);
              return;
            }
          }
        }
      });
    });

    expect(ready.startupBundlesLoaded).toBe(3);
    intPort = Number(ready.internalAddr.split(':').pop());
    const httpsPort = Number(ready.httpsAddr.split(':').pop());
    const redirectPort = Number(ready.httpRedirectAddr.split(':').pop());

    // 5. Seed real site artifacts (`platform`, `landing`, `docs` with `/workbench`)
    await seedRealPlatformSite(intPort, controlToken, {
      projectId: 'proj-platform',
      subdomain: 'platform',
      title: 'Mosetta Cabinet',
    });
    await seedRealPlatformSite(intPort, controlToken, {
      projectId: 'proj-landing',
      subdomain: 'landing',
      title: 'Mosetta Landing',
    });
    await seedRealPlatformSite(intPort, controlToken, {
      projectId: 'proj-docs',
      subdomain: 'docs',
      title: 'Mosetta Docs',
      queryDocsDb: true,
      includeWorkbench: true,
    });

    const readV8Count = async (): Promise<number> => {
      const h = await httpRequest(intPort, '127.0.0.1', '/__mosetta_vps_health__');
      expect(h.status).toBe(200);
      const body = JSON.parse(h.text) as { v8?: { total_invocations?: number } };
      return body.v8?.total_invocations ?? 0;
    };

    // 6. Verify `:80` 308 redirect for upstream host (`idp.mosetta.link`)
    const redir = await httpRequest(redirectPort, 'idp.mosetta.link', '/login?next=/');
    expect(redir.status).toBe(308);
    expect(redir.headers.location).toBe('https://idp.mosetta.link/login?next=/');

    // 7. Verify `code.mosetta.link` and `idp.mosetta.link` over HTTPS with STRICTLY ZERO V8 invocations!
    const v8BeforeZeroHop = await readV8Count();
    const codeRes = await httpsRequest(httpsPort, 'code.mosetta.link', '/projects/docs/index.json');
    expect(codeRes.status).toBe(200);
    expect(codeRes.peerAltName).toContain('DNS:code.mosetta.link');
    expect(codeRes.text).toContain('@mosetta/editor');

    const idpRes = await httpsRequest(httpsPort, 'idp.mosetta.link', '/.well-known/openid-configuration');
    expect(idpRes.status).toBe(200);
    expect(idpRes.peerAltName).toContain('DNS:idp.mosetta.link');
    const idpJson = JSON.parse(idpRes.text) as { issuer: string; seenHost: string; seenProto: string };
    expect(idpJson.issuer).toBe('https://idp.mosetta.link');
    expect(idpJson.seenHost).toBe('idp.mosetta.link');
    expect(idpJson.seenProto).toBe('https');
    expect(String(idpRes.headers['set-cookie'] ?? '')).toContain('pocket_id_session=abc123');

    const v8AfterZeroHop = await readV8Count();
    expect(v8AfterZeroHop).toBe(v8BeforeZeroHop);

    // 8. Verify real `sys:auth` bundle (`AuthServiceHttp` JWKS)
    const jwksRes = await httpsRequest(httpsPort, 'auth.mosetta.link', '/.well-known/jwks.json');
    expect(jwksRes.status, `jwks failed: ${jwksRes.text}`).toBe(200);
    const jwks = JSON.parse(jwksRes.text) as { keys: Array<{ kid: string }> };
    expect(jwks.keys.some((k) => k.kid === kid)).toBe(true);

    // 9. Verify real `sys:api` bundle (`serveApiGateway` OAuth protected resource discovery)
    const apiRes = await httpsRequest(httpsPort, 'api.mosetta.link', '/.well-known/oauth-protected-resource');
    expect(apiRes.status, `api discovery failed: ${apiRes.text}`).toBe(200);
    expect(apiRes.text).toContain('https://auth.mosetta.link');

    // 10. Verify real `docs.mosetta.link/` -> FactoryGate -> NativeWorkerLoader -> EvalDynamic -> child V8 isolate + SQLite!
    const docsRes = await httpsRequest(httpsPort, 'docs.mosetta.link', '/');
    expect(docsRes.status, `docs.mosetta.link/ failed: ${docsRes.text}\nstderr:\n${stderr}`).toBe(200);
    expect(docsRes.text).toContain('<h1>Mosetta Docs</h1>');
    expect(docsRes.text).toContain('Zero-Caddy Mosetta Runtime');

    // Warm-path hit on the same FactoryGate isolate (`modules: null`)
    const docsWarmRes = await httpsRequest(httpsPort, 'docs.mosetta.link', '/');
    expect(docsWarmRes.status, `docs.mosetta.link/ warm failed: ${docsWarmRes.text}`).toBe(200);
    expect(docsWarmRes.text).toContain('<h1>Mosetta Docs</h1>');

    // 11. Verify real `docs.mosetta.link/workbench` (private: true, browser HTML accept) -> 302 redirect to identity sign-in!
    const wbRes = await httpsRequest(httpsPort, 'docs.mosetta.link', '/workbench', { accept: 'text/html' });
    expect(wbRes.status, `docs.mosetta.link/workbench failed: ${wbRes.text}`).toBe(302);
    expect(wbRes.headers.location).toContain('/__mosetta__/identity/start');
    expect(wbRes.headers.location).toContain('workbench');

    // 12. Verify real apex `mosetta.link/` (landing via serveDedicatedProject) and `platform.mosetta.link/` (cabinet)
    const apexRes = await httpsRequest(httpsPort, 'mosetta.link', '/');
    expect(apexRes.status, `mosetta.link/ failed: ${apexRes.text}`).toBe(200);
    expect(apexRes.text).toContain('<h1>Mosetta Landing</h1>');

    const cabRes = await httpsRequest(httpsPort, 'platform.mosetta.link', '/');
    expect(cabRes.status, `platform.mosetta.link/ failed: ${cabRes.text}`).toBe(200);
    expect(cabRes.text).toContain('<h1>Mosetta Cabinet</h1>');
  }, 60_000);
});
