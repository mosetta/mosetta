import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { REGISTRY_MIGRATIONS } from '@mosetta/tenancy';
import { afterAll, describe, expect, it } from 'vitest';
import { PlatformBundleBuilder } from '../src/platform/platformBundles';

import { runRuntimeLoad } from './runtimeLoad';

const loadFile = process.env.MOSETTA_BENCH_OUT;
const rounds = loadFile ? Number(process.env.MOSETTA_BENCH_ROUNDS ?? 1) : 1;
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 14400) throw new Error('Invalid benchmark round count');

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
  readonly ttfb?: number;
}

function httpsRequest(
  port: number,
  host: string,
  reqPath: string,
  extraHeaders: Record<string, string> = {},
  post: boolean | string | { readonly put: string } = false,
): Promise<IHttpResult> {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const req = https.request(
      {
        host: '127.0.0.1',
        port,
        servername: host,
        path: reqPath,
        method: typeof post === 'object' ? 'PUT' : post ? 'POST' : 'GET',
        rejectUnauthorized: false,
        headers: { host, ...(post ? { origin: 'https://' + host, 'content-type': 'application/json' } : {}), ...extraHeaders },
      },
      (res) => {
        const ttfb = performance.now() - start;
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
            ttfb,
          });
        });
      },
    );
    req.setTimeout(35_000, () => req.destroy(new Error('HTTPS response timeout')));
    req.on('error', reject);
    req.end(typeof post === 'object' ? post.put : typeof post === 'string' ? post : post ? '{}' : undefined);
  });
}

// Chromium can split Cookie across HTTP/2 fields. A comma join hides the
// opaque login cookie from the callback even if the code and state are valid.
function splitCookieCallback(port: number, url: URL, attempt: string): Promise<IHttpResult> {
  return new Promise((resolve, reject) => {
    const client = http2.connect('https://127.0.0.1:' + port, { servername: url.hostname, rejectUnauthorized: false });
    const fail = (error: Error) => {
      client.destroy();
      reject(error);
    };
    client.on('error', fail);
    client.setTimeout(15_000, () => fail(new Error('HTTP/2 callback timeout')));
    const req = client.request({
      ':authority': url.host, ':path': url.pathname + url.search, accept: 'text/html',
      cookie: ['theme=dark', attempt, 'view=compact'],
    });
    req.on('error', fail);
    req.on('response', (headers) => {
      req.on('end', () => {
        client.close();
        resolve({ status: headers[':status'] ?? 0, headers, text: '' });
      });
      req.resume();
    });
    req.end();
  });
}

async function login(port: number, secret: string, site: string, splitCookies = false): Promise<string> {
  const cookies = new Map<string, Map<string, string>>();
  const ingest = (host: string, res: IHttpResult) => {
    const jar = cookies.get(host) ?? new Map<string, string>();
    for (const entry of res.headers['set-cookie'] ?? []) {
      const pair = entry.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    cookies.set(host, jar);
  };
  const read = (host: string) => Array.from(cookies.get(host) ?? []).map(([k, v]) => k + '=' + v).join('; ');
  const auth = 'auth.mosetta.link';
  const sign = await httpsRequest(port, auth, '/e2e/sign-in', { authorization: 'Bearer ' + secret },
    JSON.stringify({ email: 'runtime@example.test' }));
  expect(sign.status, 'local sign-in').toBe(200);
  ingest(auth, sign);
  let url = new URL('https://' + site + '/__mosetta__/identity/start?return=%2F');
  for (let i = 0; i < 10; i++) {
    expect([site, auth]).toContain(url.host);
    const result = splitCookies && url.host === site && url.pathname === '/__mosetta__/identity/callback'
      ? await splitCookieCallback(port, url, read(site))
      : await httpsRequest(port, url.host, url.pathname + url.search, { cookie: read(url.host), accept: 'text/html' });
    ingest(url.host, result);
    if (result.status < 300 || result.status >= 400 || !result.headers.location) break;
    url = new URL(result.headers.location, url);
    if (url.host === site && url.pathname === '/') break;
  }
  expect(cookies.get(site)?.has('__Host-mosetta-session'), 'SSO issued a site cookie').toBe(true);
  return read(site);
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

function seedActionDatabase(sqlDir: string, project: string, title: string): void {
  const hash = crypto.createHash('sha256').update(JSON.stringify([project, '@mosetta/editor'])).digest('hex').slice(0, 40);
  const docsDb = new DatabaseSync(path.join(sqlDir, `app_palette-${hash}.sqlite`));
  docsDb.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE docs_articles (id INTEGER PRIMARY KEY, title TEXT NOT NULL);
  `);
  docsDb.prepare('INSERT INTO docs_articles (id, title) VALUES (1, ?)').run(title);
  docsDb.close();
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
  regDb.prepare('INSERT INTO project_runtime_contexts(project_id,policy) VALUES (?,?)').run('proj-docs', 'isolated');
  if (loadFile) {
    for (let i = 0; i < 10; i++) {
      const name = 'load' + i;
      insert.run('proj-' + name, name, 'projects/proj-' + name + '/', now);
      if (process.env.MOSETTA_BENCH_SPLIT === '1' && i % 2 === 0) {
        regDb.prepare('INSERT INTO project_runtime_contexts(project_id,policy) VALUES (?,?)').run('proj-' + name, 'isolated');
      }
      seedActionDatabase(sqlDir, 'proj-' + name, name);
    }
  }
  if (!loadFile) {
    // A single publisher can serve one palette remotely and supply another as local code.
    insert.run('proj-maps', 'maps', 'projects/proj-maps/', now);
    for (const name of ['served', 'local']) {
      const brand = '@demo/' + name;
      regDb.prepare('INSERT INTO tile_palettes(id,brand,project_id,created_at) VALUES(?,?,?,?)')
        .run(name, brand, 'proj-landing', now);
      regDb.prepare('INSERT INTO palette_attachments(project_id,brand,attached_at,served_by) VALUES(?,?,?,?)')
        .run('proj-maps', brand, now, name === 'served' ? 'proj-landing' : null);
    }
    // The single synthetic SSO account owns this temporary test site only.
    regDb.exec(`
      INSERT INTO project_roles (project_id, id, title, allowances, includes)
      VALUES ('proj-docs', 'owner', 'Owner', '[{"permission":"*","scopeId":"*"}]', '[]');
      CREATE TRIGGER grant_fixture_owner AFTER INSERT ON users BEGIN
        INSERT INTO grants (project_id, user_id, role_id) VALUES ('proj-docs', NEW.id, 'owner');
      END;
    `);
  }
  regDb.exec('INSERT INTO project_access_versions(project_id, revision) SELECT id, 1 FROM projects');
  regDb.close();

  seedActionDatabase(sqlDir, 'proj-docs', 'Zero-Caddy Mosetta Runtime');
}

async function verifyPrivateMaps(intPort: number, httpsPort: number, controlToken: string, mapToken: string): Promise<void> {
  for (const name of ['served', 'local']) {
    const artifact = '@demo/' + name + '@1.0.0/card/card.ssr.mjs.map';
    const put = await httpPostJson(intPort, '/__mosetta_rt_control__/storage/put', {
      bucket: 'code-private',
      key: 'projects/landing/' + artifact,
      body: JSON.stringify({ version: 3, names: [name] }),
      contentType: 'application/json',
    }, controlToken);
    expect(put.status).toBe(200);
    const endpoint = '/v1/internal/source-map?' + new URLSearchParams({ projectId: 'proj-maps', artifact }).toString();
    const getMap = (token: string) => httpsRequest(httpsPort, 'api.mosetta.link', endpoint, { authorization: 'Bearer ' + token });
    expect((await getMap('invalid')).status).toBe(403);
    const response = await getMap(mapToken);
    expect(response.status).toBe(name === 'served' ? 404 : 200);
    if (name === 'local') expect(JSON.parse(response.text)).toEqual({ version: 3, names: ['local'] });
  }
}

async function seedRealPlatformSite(
  intPort: number,
  controlToken: string,
  opts: {
    readonly projectId: string;
    readonly subdomain: string;
    readonly title: string;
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
  // SSR has content access, but only the explicitly granted action can use SQL.
  const ssrCode = `let seen = 0; export default {
    async fetch(req, env) {
      const u = new URL(req.url);
      if (u.searchParams.get('probe') === 'contexts') {
        globalThis.views = (globalThis.views || 0) + 1;
        return new Response(String(globalThis.views), { headers: { 'cache-control': 'no-store' } });
      }
      if (u.hostname === 'docs.mosetta.link' && (seen++ || Object.prototype.used)) throw Error('SSR state leaked');
      if (u.hostname === 'docs.mosetta.link') Object.prototype.used = true;
      let title = 'unknown';
      const contentStore = env.STORE_2 || env.STORE_0;
      if (contentStore && typeof contentStore.get === 'function') {
        const docRes = await contentStore.get('pages/home/versions/1.json');
        if (docRes && docRes.ok) {
          const doc = await docRes.json();
          title = String(doc?.settings?.title ?? title);
        }
      }
      if (u.hostname.startsWith('load')) {
        let hash = 0;
        for (let i = 0; i < 650000; i++) hash = Math.imul(hash + i, 31);
        title = hash ? title : 'unexpected';
      }
      const article = env.DATABASE ? 'unexpected-database' : 'no-database';
      return new Response(
        '<!doctype html><html><head><title>' + title + '</title></head><body><h1>' + title + '</h1><p data-host="' + u.hostname + '" data-db="' + article + '">' + article + '</p></body></html>',
        { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
      );
    },
  };`;

  const actionFile = `@mosetta/editor@${ver}/articles/articles.server.mjs`;
  const actionCode = `let seen = 0; export default {
    async fetch(req, env) {
      if (!env.DATABASE) return Response.json({ error: 'missing database' }, { status: 403 });
      if (req.headers.get('x-check-outbound')) {
        try {
          await fetch('https://s3.native.internal/code/index.json');
          return Response.json({ blocked: false });
        } catch (error) {
          return Response.json({ blocked: String(error).includes('blocked by SSRF policy') });
        }
      }
      const data = await env.DATABASE.query('SELECT title FROM docs_articles WHERE id = ?', [1]);
      if (req.headers.get('x-count-context')) {
        globalThis.calls = (globalThis.calls || 0) + 1;
        return Response.json({ calls: globalThis.calls });
      }
      let denied = false;
      if (req.headers.get('x-check-policy')) {
        if (seen++ || globalThis.previous) throw Error('Action state leaked');
        globalThis.previous = true;
        try { await env.DATABASE.query("UPDATE docs_articles SET title='wrong'"); }
        catch { denied = true; }
      }
      return Response.json({ title: data.rows[0][0], denied });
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
  await put('code-private', `${privPrefix}${actionFile}`, actionCode, 'application/javascript');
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
        id: `@mosetta/editor@${ver}/articles/server`,
        reference: { namespace: '@mosetta/editor', name: 'articles', version: ver, type: 'server' },
        file: actionFile,
        integrity: sriOf(actionCode),
        assets: [],
        dependencies: [],
        actions: ['read', 'other'],
        offers: { actions: ['read', 'other'].map((name) => ({ name, description: '', input: {}, capabilities: ['database.read'] })), handlers: [] },
      },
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

/** Change preferences through the host HTTP surface without replacing a bundle. */
async function verifyRuntimePreferences(port: number, cookie: string): Promise<void> {
  const host = 'docs.mosetta.link';
  const path = '/__mosetta__/runtime-context';
  const browser = { cookie, 'sec-fetch-site': 'same-origin' };
  const article = '@mosetta/editor/articles/read';
  const page = '?kind=ssr&id=home';
  const action = '?kind=action&id=' + encodeURIComponent(article);
  const headers = { ...browser, 'cache-control': 'no-cache', 'x-count-context': '1' };
  const set = async (query: string, contextPolicy: string) => {
    const r = await httpsRequest(port, host, path + query, browser, { put: JSON.stringify({ contextPolicy }) });
    expect(r.status, r.text).toBe(200);
  };
  const count = async (name?: string) => {
    const url = name ? '/api/server-action/@mosetta/editor@1.0.0/articles/server/' + name : '/?probe=contexts';
    const r = await httpsRequest(port, host, url, headers, Boolean(name));
    expect(r.status, r.text).toBe(200);
    const n = name ? Number((JSON.parse(r.text) as { calls: number }).calls) : Number(r.text);
    expect(Number.isSafeInteger(n), (name ?? 'SSR') + ': ' + r.text.slice(0, 90)).toBe(true);
    return n;
  };
  const catalog = await httpsRequest(port, host, path + '?catalog=1', browser);
  expect(catalog.status, catalog.text).toBe(200);
  expect(JSON.parse(catalog.text).targets).toEqual(expect.arrayContaining([
    { kind: 'ssr', id: 'home' }, { kind: 'action', id: article },
  ]));
  await set(page, 'reusable');
  await set(action, 'reusable');
  // Four V8 threads at most. At least one must see a repeated invocation.
  for (const name of [undefined, 'read']) {
    const visits = [];
    for (let i = 0; i < 6; i++) visits.push(await count(name));
    expect(Math.max(...visits)).toBeGreaterThan(1);
  }
  for (let i = 0; i < 6; i++) expect(await count('other')).toBe(1);
  for (const query of [page, action]) {
    await set(query, 'isolated');
    await set(query, 'reusable');
    expect(await count(query === action ? 'read' : undefined)).toBe(1);
    await set(query, 'inherit');
    const inherited = await httpsRequest(port, host, path + query, browser);
    expect(JSON.parse(inherited.text)).toMatchObject({ contextPolicy: 'isolated', handlerPolicy: 'inherit' });
  }
}

async function startTraceReceiver() {
  const secret = crypto.randomBytes(32).toString('hex');
  const completed = new Map<string, number[]>();
  const mode = { status: 204, secret, hold: undefined as Promise<void> | undefined };
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/server' || req.headers['x-mosetta-ingest-secret'] !== mode.secret) {
      req.resume();
      res.writeHead(403).end();
      return;
    }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      try {
        const { events } = JSON.parse(body);
        if (!Array.isArray(events)) throw new Error('Expected telemetry events');
        for (const event of events) {
          if (event?.projectId === 'proj-docs' && event.name === 'request.end' && event.stage === 'edge' && event.statusCode === 200
            && event.host === 'docs.mosetta.link' && event.path === '/' && typeof event.traceId === 'string') {
            completed.set(event.traceId, [...completed.get(event.traceId) ?? [], mode.status]);
          }
        }
        const status = mode.status;
        const acknowledge = () => {
          res.writeHead(status).end();
        };
        if (mode.hold) void mode.hold.then(acknowledge);
        else acknowledge();
      } catch {
        res.writeHead(400).end();
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as { port: number };
  return {
    server,
    completed,
    mode,
    env: { TELEMETRY_INGEST_URL: `http://127.0.0.1:${port}`, TELEMETRY_INGEST_SECRET: secret },
  };
}

const HAS_RT_BIN = Boolean(resolveRtBinary());

describe.skipIf(!HAS_RT_BIN)('PM-0165 real production bundles + no-Caddy HTTPS/ACME + upstream proxy E2E', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-pm0165-real-e2e-'));
  let mockIdpServer: http.Server | null = null;
  let receiver: Awaited<ReturnType<typeof startTraceReceiver>> | undefined;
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
    if (receiver) {
      const { server } = receiver;
      await new Promise<void>((resolve) => server.close(() => resolve()));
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

    if (!loadFile) receiver = await startTraceReceiver();

    // 3. Seed registry.sqlite + normalized app_proj-docs.sqlite
    const sqlDir = path.join(workDir, 'sql');
    const storageDir = path.join(workDir, 'storage');
    const certsDir = path.join(workDir, 'certs');
    seedRegistryAndAppDb(sqlDir);

    const { kid, keysJson } = await generateSigningKeySet();
    controlToken = crypto.randomBytes(24).toString('hex');
    const secretsKey = crypto.randomBytes(32).toString('base64');
    const internalSecret = crypto.randomBytes(32).toString('hex');
    const mapToken = crypto.randomBytes(32).toString('hex');
    const signInSecret = crypto.randomBytes(32).toString('hex');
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
        '--workers', loadFile ? '6' : '4',
        ...(loadFile ? ['--disable-edge-cache'] : []),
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
          ...(!loadFile ? { SOURCE_MAP_TOKEN: mapToken } : {}),
          ...receiver?.env,
          E2E_SIGN_IN_SECRET: signInSecret,
          E2E_SIGN_IN_ALLOWLIST: 'runtime@example.test',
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
          EDIT_PAGES: '', // A standalone deployment must still require sign-in for the editor.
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
      stderr = (stderr + chunk.toString('utf8')).slice(-32768);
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
      includeWorkbench: true,
    });

    if (loadFile && rtProc.pid) {
      const sessions = new Map<string, string>();
      for (let i = 0; i < 10; i++) {
        const name = 'load' + i;
        await seedRealPlatformSite(intPort, controlToken, {
          subdomain: name, projectId: 'proj-' + name, title: name, includeWorkbench: true,
        });
        if (process.env.MOSETTA_BENCH_SSO === '1') {
          const host = name + '.mosetta.link';
          sessions.set(host, await login(httpsPort, signInSecret, host));
        }
      }
      const probe: Parameters<typeof runRuntimeLoad>[0] = {
        pid: rtProc.pid,
        health: async () => JSON.parse((await httpRequest(intPort, '127.0.0.1', '/__mosetta_vps_health__')).text),
        fetch: async (host, route, post) => {
          const cookie = post ? sessions.get(host) : undefined;
          const res = await httpsRequest(httpsPort, host, route, {
            accept: post ? 'application/json' : 'text/html', ...(cookie ? { cookie } : {}),
          }, post);
          return { ...res, ttfb: res.ttfb ?? 0 };
        },
      };
      await runRuntimeLoad(probe, loadFile, rounds, async (round) => {
        if (round > 0 && sessions.size > 0 && round % 10 === 0) {
          for (const host of sessions.keys()) sessions.set(host, await login(httpsPort, signInSecret, host));
        }
      });
      return;
    }

    const readV8Count = async (): Promise<number> => {
      const h = await httpRequest(intPort, '127.0.0.1', '/__mosetta_vps_health__');
      expect(h.status).toBe(200);
      const body = JSON.parse(h.text) as { engine?: { total_invocations?: number } };
      return body.engine?.total_invocations ?? 0;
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

    if (!loadFile) await verifyPrivateMaps(intPort, httpsPort, controlToken, mapToken);

    // 9. Verify real `sys:api` bundle (`serveApiGateway` OAuth protected resource discovery)
    const apiRes = await httpsRequest(httpsPort, 'api.mosetta.link', '/.well-known/oauth-protected-resource');
    expect(apiRes.status, `api discovery failed: ${apiRes.text}`).toBe(200);
    expect(apiRes.text).toContain('https://auth.mosetta.link');

    // Each native fetch must start its own delivery, even while earlier responses
    // are outstanding in the same warm system realm.
    if (receiver) {
      const { mode, completed } = receiver;
      const hold = Promise.withResolvers<void>();
      mode.hold = hold.promise;
      try {
        const ids = new Set<string>();
        for (let wave = 0; wave < 2; wave++) {
          const pages = await Promise.all(Array.from({ length: 4 }, (_, i) => (
            httpsRequest(httpsPort, 'docs.mosetta.link', '/?parallel=' + (wave * 4 + i))
          )));
          for (const page of pages) {
            expect(page.status).toBe(200);
            expect(page.text).toContain('<h1>Mosetta Docs</h1>');
            const trace = page.headers['x-mosetta-trace-id'];
            expect(typeof trace === 'string' && trace.length > 0).toBe(true);
            ids.add(String(trace));
          }
        }
        expect(ids.size).toBe(8);
        await expect.poll(() => [...ids].map(id => completed.get(id)), {
          timeout: 4000, message: 'A pending telemetry response must not block a sibling invocation',
        }).toEqual(Array.from(ids, () => [204]));
      } finally {
        mode.hold = undefined;
        hold.resolve();
      }
    }

    // 10. Verify real `docs.mosetta.link/` -> FactoryGate -> NativeWorkerLoader -> EvalDynamic -> child V8 isolate + SQLite!
    const docsRes = await httpsRequest(httpsPort, 'docs.mosetta.link', '/');
    expect(docsRes.status, `docs.mosetta.link/ failed: ${docsRes.text}\nstderr:\n${stderr}`).toBe(200);
    expect(docsRes.text).toContain('<h1>Mosetta Docs</h1>');
    expect(docsRes.text).toContain('no-database');
    await login(httpsPort, signInSecret, 'docs.mosetta.link');
    const session = await login(httpsPort, signInSecret, 'docs.mosetta.link', true);
    const article = await httpsRequest(httpsPort, 'docs.mosetta.link', '/api/server-action/@mosetta/editor@1.0.0/articles/server/read', { cookie: session, 'x-check-policy': '1' }, true);
    expect(article.status, article.text + stderr.slice(-1400)).toBe(200);
    expect(JSON.parse(article.text)).toEqual({ title: 'Zero-Caddy Mosetta Runtime', denied: true });

    // An ordinary action reaches the public network policy, never the private storage binding.
    const network = await httpsRequest(httpsPort, 'docs.mosetta.link',
      '/api/server-action/@mosetta/editor@1.0.0/articles/server/read', { cookie: session, 'x-check-outbound': '1' }, true);
    expect(network.status).toBe(200);
    expect(JSON.parse(network.text)).toEqual({ blocked: true });

    // Independent state even when the loader knows the graph and requests overlap.
    for (let wave = 0; wave < 2; wave++) {
      await Promise.all(Array.from({ length: 4 }, async (_, i) => {
        const headers = { cookie: session, 'x-check-policy': '1', 'cache-control': 'no-cache' };
        const page = await httpsRequest(httpsPort, 'docs.mosetta.link', '/?request=' + (wave * 4 + i), headers);
        expect(page.status, page.text).toBe(200);
        expect(page.text).toContain('<h1>Mosetta Docs</h1>');
        const action = await httpsRequest(httpsPort, 'docs.mosetta.link', '/api/server-action/@mosetta/editor@1.0.0/articles/server/read', headers, true);
        expect(action.status, action.text).toBe(200);
        expect(JSON.parse(action.text)).toEqual({ title: 'Zero-Caddy Mosetta Runtime', denied: true });
      }));
    }
    if (!loadFile) await verifyRuntimePreferences(httpsPort, session);
    // Warm graph hits must still use independent project state.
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

    // The native platform delivers the SSR trace in waitUntil after returning the page.
    if (receiver) {
      const { completed, mode } = receiver;
      const expected = new Map<string, number[]>();
      const verifyTrace = async (response: IHttpResult, status: number) => {
        const traceId = String(response.headers['x-mosetta-trace-id'] ?? '');
        expect(traceId).toMatch(/^.+$/);
        expect(expected.has(traceId)).toBe(false);
        expected.set(traceId, [status]);
        await expect.poll(() => completed.get(traceId), {
          timeout: 5_000,
          message: 'Expected one authenticated POST /v1/server with the completed docs SSR trace',
        }).toEqual([status]);
      };
      await verifyTrace(docsRes, 204);
      // A refused batch must not fail the page or suppress subsequent delivery.
      for (const status of [503, 204]) {
        mode.status = status;
        const page = await httpsRequest(httpsPort, 'docs.mosetta.link', '/?delivery=' + status);
        expect(page.status).toBe(200);
        expect(page.text).toContain('<h1>Mosetta Docs</h1>');
        await verifyTrace(page, status);
      }
      mode.secret = crypto.randomBytes(32).toString('hex');
      const rotate = await httpPostJson(intPort, '/__mosetta_rt_control__/secrets/set', {
        projectId: 'sys:platform', name: 'TELEMETRY_INGEST_SECRET', value: mode.secret,
      }, controlToken);
      expect(rotate.status).toBe(200);
      const rotated = await httpsRequest(httpsPort, 'docs.mosetta.link', '/?delivery=rotated');
      expect(rotated.status).toBe(200);
      await verifyTrace(rotated, 204);
      for (const [traceId, statuses] of expected) expect(completed.get(traceId)).toEqual(statuses);
    }
  }, loadFile ? (rounds > 1 ? 172_800_000 : 1_800_000) : 60_000);
});
