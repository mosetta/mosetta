// Integration test for PM-0133 project-centric `mosetta dev --site <url>` v2 over unified Capabilities HTTP API:
// verifies SHA-256 palette caching, offline restart, local > remote override (SSR + HMR), e-commerce scenario
// (local cart + proxied remote catalog ServerAction), transparent remote palette IDatabase over HTTP (read-only
// safety guard by default, --remote-write, --local-db, new palette local SQLite), CLI token isolation security
// boundary (isolate never sees `mosetta login` token), lazy public/private media read-through, and `--sandbox`.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { startDev } from '../../cli/src/dev.mjs';
import { initProject } from '../../cli/src/init.mjs';
import { staticBuild } from '../../cli/src/staticBuild.mjs';
import { sha256DigestOf } from '../../dev-runtime/src/twin/twinCache.ts';
import { isReadOnlySql } from '../../host-platform/src/capabilities/sqlReadOnlyGuard.ts';
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { freePort } from './harness/freePort.mjs';

// Keep ephemeral manifests with fixtures while the repository-wide package audit runs.
const integrationRoot = fileURLToPath(new URL('./fixtures/', import.meta.url));
const sharedModules = fileURLToPath(new URL('../node_modules', import.meta.url));
const tempDirs = [];

const PUB_ID = '11111111-1111-1111-1111-111111111111';
const PUB_INC = '22222222-2222-2222-2222-222222222222';
const PRIV_ID = '33333333-3333-3333-3333-333333333333';
const PRIV_INC = '44444444-4444-4444-4444-444444444444';
const PUB_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const PRIV_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
const OWNER_TOKEN = 'dev-oauth-owner-secret-token-999';
const DOWNSCOPED_TOKEN = 'ro-downscoped-capabilities-token-111';

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(integrationRoot, prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

async function buildRemoteCatalogDist() {
  const dir = makeTempDir('.twin-catalog-kit-');
  const outDir = makeTempDir('.twin-catalog-kit-dist-');
  fs.symlinkSync(sharedModules, path.join(dir, 'node_modules'));
  writeFiles(dir, {
    'package.json': JSON.stringify({
      name: 'catalog-kit',
      version: '0.0.1',
      type: 'module',
      exports: {
        './main': './tiles/main/main.component.tsx',
        './banner': './tiles/banner/banner.component.tsx',
      },
      mosetta: { title: 'Catalog Kit' },
      dependencies: {
        '@mosetta/react': 'workspace:*',
        '@mosetta/settings': 'workspace:*',
        react: '^19.0.0',
        'react-dom': '^19.0.0',
      },
    }, null, 2),
    'config.json': JSON.stringify({ namespace: 'catalog-kit' }),
    'tiles/main/main.component.tsx': [
      "import { defineRootComponentSide } from '@mosetta/react';",
      "import { defaultReactRoot } from '@mosetta/react/start';",
      'export default defineRootComponentSide(defaultReactRoot);',
    ].join('\n'),
    'tiles/main/main.script.tsx': [
      "import { startAndMount } from '@mosetta/react/start';",
      'void startAndMount();',
    ].join('\n'),
    'tiles/banner/banner.component.tsx': [
      "import { defineComponentSide } from '@mosetta/react';",
      'function RemoteBanner() {',
      '  return <div data-test-id="remote-banner">CATALOG_KIT_BANNER_FROM_CACHE</div>;',
      '}',
      'export default defineComponentSide({ Component: RemoteBanner });',
    ].join('\n'),
  });
  await staticBuild(dir, { ...nodeBinding, outDir, showcase: false });
  return outDir;
}

async function startMockRemoteSite({ catalogKitDist }) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const auditLog = [];

  // Real isolated per-palette SQLite DB on the remote site for `twin-demo` (the local cart palette)
  const remoteCartDb = new DatabaseSync(':memory:');
  remoteCartDb.exec('CREATE TABLE cart_items (id INTEGER PRIMARY KEY AUTOINCREMENT, sku TEXT NOT NULL, qty INTEGER NOT NULL)');
  remoteCartDb.prepare('INSERT INTO cart_items (sku, qty) VALUES (?, ?)').run('HOODIE-M', 2);

  const homeDoc = {
    id: 'home',
    reference: 'catalog-kit@0.0.1/main',
    pattern: '/',
    ssr: true,
    settings: {
      versions: {
        shared: {
          react: { singleton: true },
          'react-dom': { singleton: true },
          scheduler: { singleton: true },
          '@mosetta/di': { singleton: true },
          '@mosetta/runtime': { singleton: true },
        },
      },
    },
    children: [
      { id: 'b1', reference: 'catalog-kit@0.0.1/banner', children: [] },
      { id: 'h1', reference: 'twin-demo@0.0.1/hero', settings: { heading: 'Snapshot Title' }, children: [] },
    ],
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', origin);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    auditLog.push({
      method: req.method,
      pathname: url.pathname,
      body: bodyText,
      auth: req.headers.authorization ?? null,
      capMode: req.headers['x-mosetta-capabilities-mode'] ?? null,
    });

    const json = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(payload));
    };

    // Unified Capabilities HTTP API: downscope CLI token to *.read
    if (url.pathname === '/__mosetta__/capabilities/downscope' && req.method === 'POST') {
      if (req.headers.authorization !== `Bearer ${OWNER_TOKEN}`) {
        return json(401, { error: { code: 'UNAUTHORIZED' } });
      }
      return json(200, {
        accessToken: DOWNSCOPED_TOKEN,
        capabilities: ['content.read', 'media.read', 'code.read', 'repositories.read', 'database.read', 'actions.invoke'],
      });
    }

    // Unified Capabilities HTTP API: site snapshot
    if (url.pathname === '/__mosetta__/capabilities' && req.method === 'GET') {
      const readOnly = req.headers['x-mosetta-capabilities-mode'] === 'read-only'
        || req.headers.authorization === `Bearer ${DOWNSCOPED_TOKEN}`;
      return json(200, {
        version: 1,
        site: {
          id: 'proj_shop',
          subdomain: 'my-shop',
          namespace: 'my-shop',
          origin,
          publicOrigin: origin,
          platformOrigin: origin,
          apiOrigin: origin,
        },
        capabilities: readOnly
          ? ['content.read', 'media.read', 'code.read', 'repositories.read', 'database.read', 'actions.invoke']
          : ['content.read', 'content.write', 'media.read', 'media.write', 'code.read', 'database.read', 'database.write', 'actions.invoke'],
        readOnly,
        disabledDistributions: [],
        disabledExtensions: [],
        palettes: [
          { palette: 'catalog-kit', source: 'catalog-kit', publicBase: `${origin}/code/catalog-kit/`, hasPrivateCode: true },
          { palette: 'twin-demo', source: 'my-shop', publicBase: `${origin}/code/twin-demo/`, hasPrivateCode: true },
        ],
        servedServices: [{ brand: '@mosetta/assistant', publisher: origin }],
        declaredSecrets: [
          { scope: '/twin-demo', name: 'LOCAL_ONLY_KEY' },
          { scope: '/twin-demo', name: 'MISSING_REMOTE_KEY' },
        ],
        mediaBase: `${origin}/__mosetta__/media/resource/`,
      });
    }

    // Unified Capabilities HTTP API: per-palette remote SQLite DB (`twin-demo`)
    if (url.pathname.startsWith('/__mosetta__/capabilities/database/') && req.method === 'POST') {
      const rest = url.pathname.slice('/__mosetta__/capabilities/database/'.length);
      const [encodedPalette, op] = rest.split('/');
      const palette = decodeURIComponent(encodedPalette ?? '');
      if (palette !== 'twin-demo') return json(404, { error: { code: 'PALETTE_NOT_FOUND' } });
      const readOnly = req.headers['x-mosetta-capabilities-mode'] === 'read-only'
        || req.headers.authorization === `Bearer ${DOWNSCOPED_TOKEN}`;
      const body = JSON.parse(bodyText || '{}');
      if (op === 'query') {
        if (readOnly && !isReadOnlySql(body.sql ?? '')) {
          return json(403, {
            error: {
              code: 'DATABASE_READ_ONLY',
              message: 'Write queries require database.write',
              hint: 'Pass --remote-write for staging or --local-db for ephemeral local SQLite',
            },
          });
        }
        const stmt = remoteCartDb.prepare(body.sql);
        const params = Array.isArray(body.params) ? body.params : [];
        if (isReadOnlySql(body.sql)) {
          const objects = stmt.all(...params);
          const columns = objects.length > 0 ? Object.keys(objects[0]) : [];
          const rows = objects.map((row) => columns.map((col) => row[col]));
          return json(200, { columns, rows, changes: 0, lastRowId: 0, rowsRead: rows.length, rowsWritten: 0 });
        }
        const info = stmt.run(...params);
        const changes = Number(info.changes ?? 0);
        return json(200, { columns: [], rows: [], changes, lastRowId: Number(info.lastInsertRowid ?? 0), rowsRead: 0, rowsWritten: changes });
      }
      if (op === 'migrate') {
        if (readOnly) {
          return json(403, { error: { code: 'DATABASE_READ_ONLY', message: 'Migrations require database.write' } });
        }
        const applied = [];
        for (const m of body.migrations ?? []) {
          remoteCartDb.exec(m.sql);
          applied.push(m.name);
        }
        return json(200, { applied });
      }
      return json(404, { error: { code: 'UNSUPPORTED_DB_OP' } });
    }

    // Unified Capabilities HTTP API: proxied remote non-local ServerAction (`catalog-kit`)
    if (url.pathname === '/__mosetta__/capabilities/actions/catalog-kit@0.0.1/products/server/listProducts' && req.method === 'POST') {
      return json(200, {
        ok: true,
        source: 'remote-catalog-action',
        products: [{ sku: 'HOODIE-M', title: 'Mosetta Hoodie', price: 79 }],
        authToken: req.headers.authorization ?? null,
        readOnlyMode: req.headers['x-mosetta-capabilities-mode'] ?? null,
      });
    }

    if (url.pathname.startsWith('/code/catalog-kit/') && req.method === 'GET') {
      const rel = url.pathname.slice('/code/catalog-kit/'.length);
      const filePath = path.join(catalogKitDist, 'public', rel);
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        const ext = path.extname(filePath).toLowerCase();
        const ctype = ext === '.json' ? 'application/json' : ext === '.css' ? 'text/css' : 'text/javascript';
        res.writeHead(200, { 'content-type': ctype });
        res.end(fs.readFileSync(filePath));
        return;
      }
      res.writeHead(404);
      res.end();
      return;
    }

    if (url.pathname.startsWith('/__mosetta__/capabilities/code/catalog-kit/') && req.method === 'GET') {
      const rel = url.pathname.slice('/__mosetta__/capabilities/code/catalog-kit/'.length);
      const filePath = path.join(catalogKitDist, 'private', rel);
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        const ext = path.extname(filePath).toLowerCase();
        const ctype = ext === '.json' ? 'application/json' : 'text/javascript';
        res.writeHead(200, { 'content-type': ctype });
        res.end(fs.readFileSync(filePath));
        return;
      }
      res.writeHead(404);
      res.end();
      return;
    }

    if (url.pathname === '/mcp' && req.method === 'POST') {
      const rpc = JSON.parse(bodyText);
      const tool = rpc?.params?.name;
      const args = rpc?.params?.arguments ?? {};
      if (tool === 'list_pages') {
        return json(200, {
          jsonrpc: '2.0',
          id: 1,
          result: { structuredContent: args.kind === 'pages' ? [{ name: 'home', scopeId: 'common', live: 1 }] : [] },
        });
      }
      if (tool === 'read_page' && args.name === 'home') {
        return json(200, { jsonrpc: '2.0', id: 1, result: { structuredContent: { page: homeDoc } } });
      }
      if (tool === 'list_media') {
        return json(200, {
          jsonrpc: '2.0',
          id: 1,
          result: {
            structuredContent: {
              items: [
                { resourceId: PUB_ID, incarnation: PUB_INC, sha256: sha256DigestOf(PUB_PNG).sha256, type: 'image/png', name: 'pub.png', scopeId: 'common', published: true },
                { resourceId: PRIV_ID, incarnation: PRIV_INC, sha256: sha256DigestOf(PRIV_PNG).sha256, type: 'image/png', name: 'priv.png', scopeId: 'common', published: false },
              ],
            },
          },
        });
      }
      if (tool === 'read_media' && args.resourceId === PRIV_ID) {
        return json(200, {
          jsonrpc: '2.0',
          id: 1,
          result: { structuredContent: { dataBase64: PRIV_PNG.toString('base64'), type: 'image/png' } },
        });
      }
      return json(400, { jsonrpc: '2.0', id: 1, error: { code: -32601, message: `unexpected tool ${tool}` } });
    }

    if (url.pathname === `/__mosetta__/media/resource/${PUB_ID}/${PUB_INC}` && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(PUB_PNG);
      return;
    }

    if (url.pathname === '/api/server-action/@mosetta/assistant@0.0.1/chat/server/ask' && req.method === 'POST') {
      return json(200, { ok: true, from: 'live-served-by', hasAuth: Boolean(req.headers.authorization) });
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    origin,
    auditLog,
    readRemoteCartRows: () => remoteCartDb.prepare('SELECT id, sku, qty FROM cart_items ORDER BY id').all(),
    close: () => new Promise((resolve) => {
      remoteCartDb.close();
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('project-centric mosetta dev --site <url> v2 over Capabilities HTTP API (PM-0133)', () => {
  it('runs e-commerce twin (local cart + proxied remote catalog), remote HTTP DB with read-only guard / --remote-write / --local-db, CLI token isolation, offline restart, and --sandbox', async () => {
    const catalogKitDist = await buildRemoteCatalogDist();
    const remote = await startMockRemoteSite({ catalogKitDist });
    const cacheDir = makeTempDir('.twin-cache-');
    const appDir = makeTempDir('.twin-local-app-');

    try {
      // 1. Scaffold local cart palette linked directly via `--site <url>`
      await initProject({
        dir: appDir,
        template: 'starter',
        name: 'twin-demo',
        site: remote.origin,
        yes: true,
        quiet: true,
      });
      fs.symlinkSync(sharedModules, path.join(appDir, 'node_modules'));

      const heroPath = path.join(appDir, 'tiles', 'hero', 'hero.component.tsx');
      const origHero = fs.readFileSync(heroPath, 'utf8');
      writeFiles(appDir, {
        '.env.local': 'LOCAL_ONLY_KEY=strictly-local-secret-value\n',
        'tiles/hero/hero.component.tsx': origHero.replace('</h1>', ' LOCAL_HERO_OVERRIDE_V1</h1>'),
        'tiles/cart/cartCommon.ts': [
          "import { ServerActionToken } from '@mosetta/server-action/core';",
          "export const readCartToken = new ServerActionToken<Record<string, never>, { items: unknown[] }>({ actionName: 'readCart' });",
          "export const addCartToken = new ServerActionToken<{ sku: string; qty: number }, { ok: boolean }>({ actionName: 'addCart' });",
          "export const tokenProbeToken = new ServerActionToken<Record<string, never>, { secret: string | null; envBlocked: boolean; leaked: boolean }>({ actionName: 'tokenProbe' });",
        ].join('\n'),
        'tiles/cart/cart.server.ts': [
          "import { DATABASE_TOKEN, defineServerSide, DiInject, DiServerAction, SECRETS_TOKEN, ServerAction } from '@mosetta/server-action/server';",
          "import type { ICreateSchema, IDatabase, ISecrets } from '@mosetta/server-action/server';",
          "import { addCartToken, readCartToken, tokenProbeToken } from './cartCommon';",
          "@DiServerAction(readCartToken, { description: 'Read cart items', readOnly: true, capabilities: ['database.read'] })",
          'class ReadCartAction extends ServerAction<Record<string, never>, { items: unknown[] }> {',
          '  constructor(@DiInject(DATABASE_TOKEN) private readonly db: IDatabase) { super(); }',
          '  authorize() { return true; }',
          '  createSchema({ builder }: ICreateSchema) { return builder.object({}); }',
          "  async action() { const res = await this.db.prepare('SELECT id, sku, qty FROM cart_items ORDER BY id').all(); return { items: res.results }; }",
          '}',
          "@DiServerAction(addCartToken, { description: 'Add cart item', capabilities: ['database.write'] })",
          'class AddCartAction extends ServerAction<{ sku: string; qty: number }, { ok: boolean }> {',
          '  constructor(@DiInject(DATABASE_TOKEN) private readonly db: IDatabase) { super(); }',
          '  authorize() { return true; }',
          '  createSchema({ builder }: ICreateSchema) { return builder.object({ sku: builder.string(), qty: builder.number() }); }',
          "  async action({ input }: { input: { sku: string; qty: number } }) { await this.db.prepare('INSERT INTO cart_items (sku, qty) VALUES (?, ?)').bind(input.sku, input.qty).run(); return { ok: true }; }",
          '}',
          "@DiServerAction(tokenProbeToken, { description: 'Verify CLI OAuth token is never exposed to isolate', readOnly: true, capabilities: ['secrets'] })",
          'class TokenProbeAction extends ServerAction<Record<string, never>, { secret: string | null; envBlocked: boolean; leaked: boolean }> {',
          '  private seenAuth: string | null = null;',
          '  private seenCookie: string | null = null;',
          '  constructor(@DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets) { super(); }',
          "  authorize({ request }: { request: Request }) { this.seenAuth = request.headers.get('authorization'); this.seenCookie = request.headers.get('cookie'); return true; }",
          '  createSchema({ builder }: ICreateSchema) { return builder.object({}); }',
          '  async action() {',
          "    const secret = await this.secrets.get('LOCAL_ONLY_KEY');",
          "    const tokenSecret = await this.secrets.get('MOSETTA_TOKEN');",
          '    let envBlocked = false;',
          '    let envText = "";',
          '    try { envText = typeof process !== "undefined" && process.env ? JSON.stringify(process.env) : ""; } catch { envBlocked = true; }',
          '    const gVals = Object.keys(globalThis).map((k) => { try { const v = (globalThis as Record<string, unknown>)[k]; return typeof v === "string" ? v : k; } catch { return k; } }).join(",");',
          '    const haystack = [envText, gVals, tokenSecret ?? "", this.seenAuth ?? "", this.seenCookie ?? ""].join("|");',
          `    const leaked = haystack.includes(${JSON.stringify(OWNER_TOKEN)}) || haystack.includes(${JSON.stringify(DOWNSCOPED_TOKEN)});`,
          '    return { secret, envBlocked, leaked };',
          '  }',
          '}',
          'export default defineServerSide({ services: [ReadCartAction, AddCartAction, TokenProbeAction] });',
        ].join('\n'),
      });
      const pkgPath = path.join(appDir, 'package.json');
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      expect(pkg.devDependencies['@mosetta/editor']).toBeUndefined();
      pkg.exports['./cart'] = './tiles/cart/cart.server.ts';
      fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

      // 2. Start default safe local dev over Capabilities HTTP API (*.read downscope + remote DB reads)
      const dev = await startDev({
        ...nodeBinding,
        root: appDir,
        port: await freePort(),
        site: remote.origin,
        cacheDir,
        token: OWNER_TOKEN,
        allowedTokenOrigins: [remote.origin],
        typecheck: false,
        quiet: true,
      });

      try {
        expect(dev.sandbox).toBe(false);
        expect(dev.twin.offline).toBe(false);
        expect(dev.twin.remoteWrite).toBe(false);
        expect(dev.twin.remoteAuth.downscoped).toBe(true);
        expect(dev.twin.remoteAuth.token).toBe(DOWNSCOPED_TOKEN);
        expect(dev.twin.skippedLocalPalettes).toContain('twin-demo');
        expect(dev.twin.releases.map((r) => r.palette)).toEqual(['catalog-kit']);

        // 3. SSR merges pre-built cached catalog-kit + local override of twin-demo
        const ssrRes = await fetch(`${dev.origin}/`);
        expect(ssrRes.status).toBe(200);
        const ssrHtml = await ssrRes.text();
        expect(ssrHtml).toContain('CATALOG_KIT_BANNER_FROM_CACHE');
        expect(ssrHtml).toContain('LOCAL_HERO_OVERRIDE_V1');

        // 4. E-commerce scenario: remote catalog ServerAction proxies transparently through Capabilities HTTP API
        const catalogRes = await fetch(`${dev.origin}/api/server-action/catalog-kit@0.0.1/products/server/listProducts`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        expect(catalogRes.status).toBe(200);
        expect(await catalogRes.json()).toEqual({
          ok: true,
          source: 'remote-catalog-action',
          products: [{ sku: 'HOODIE-M', title: 'Mosetta Hoodie', price: 79 }],
          authToken: `Bearer ${DOWNSCOPED_TOKEN}`,
          readOnlyMode: 'read-only',
        });

        // 5. Local cart IDatabase transparently reads live remote cart DB over HTTP
        const readCartRes = await fetch(`${dev.origin}/api/server-action/twin-demo@0.0.1/cart/server/readCart`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        expect(readCartRes.status).toBe(200);
        expect(await readCartRes.json()).toEqual({ items: [{ id: 1, sku: 'HOODIE-M', qty: 2 }] });

        // 6. Default safety guard blocks mutating remote DB writes with clear hint (--remote-write / --local-db)
        const blockedWrite = await fetch(`${dev.origin}/api/server-action/twin-demo@0.0.1/cart/server/addCart`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sku: 'CAP-S', qty: 1 }),
        });
        expect(blockedWrite.status).toBeGreaterThanOrEqual(400);
        const blockedText = await blockedWrite.text();
        expect(blockedText).toMatch(/--remote-write.*--local-db|DATABASE_READ_ONLY/i);
        expect(remote.readRemoteCartRows()).toHaveLength(1);

        // 7. SECURITY: isolate reads local `.env.local` secret and NEVER sees CLI OAuth token (owner or downscoped)
        const probeRes = await fetch(`${dev.origin}/api/server-action/twin-demo@0.0.1/cart/server/tokenProbe`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        expect(probeRes.status).toBe(200);
        expect(await probeRes.json()).toEqual({ secret: 'strictly-local-secret-value', envBlocked: true, leaked: false });

        // 8. HMR live edit of local tile immediately overrides remote without restarting dev
        writeFiles(appDir, {
          'tiles/hero/hero.component.tsx': origHero.replace('</h1>', ' LOCAL_HERO_HMR_V2</h1>'),
        });
        await dev.builder.rebuild(true);
        const updatedHtml = await (await fetch(`${dev.origin}/`)).text();
        expect(updatedHtml).toContain('LOCAL_HERO_HMR_V2');
        expect(updatedHtml).toContain('CATALOG_KIT_BANNER_FROM_CACHE');

        // 9. Lazy read-through public & private media + local-only upload
        const pubRes = await fetch(`${dev.origin}/__mosetta__/media/resource/${PUB_ID}/${PUB_INC}`);
        expect(pubRes.status).toBe(200);
        expect(Buffer.from(await pubRes.arrayBuffer())).toEqual(PUB_PNG);
        expect((await fetch(`${dev.origin}/__mosetta__/media/resource/${PRIV_ID}/${PRIV_INC}`)).status).toBe(401);

        const loginRes = await fetch(dev.browserLink, { redirect: 'manual' });
        expect(loginRes.status).toBe(303);
        const cookie = loginRes.headers.get('set-cookie').split(';')[0];
        const privAuthed = await fetch(`${dev.origin}/__mosetta__/media/resource/${PRIV_ID}/${PRIV_INC}`, {
          headers: { cookie, 'sec-fetch-site': 'same-origin' },
        });
        expect(privAuthed.status).toBe(200);
        expect(Buffer.from(await privAuthed.arrayBuffer())).toEqual(PRIV_PNG);

        // 10. Verify zero `/__mosetta__/dev-twin` and zero `/secrets` requests were ever sent
        for (const call of remote.auditLog) {
          expect(call.pathname).not.toContain('dev-twin');
          expect(call.pathname).not.toContain('/secrets');
        }
      } finally {
        await dev.shutdown();
      }

      // 11. `--remote-write` lifts safety guard and lets local cart INSERT into remote DB over HTTP
      const rwDev = await startDev({
        ...nodeBinding,
        root: appDir,
        port: await freePort(),
        site: remote.origin,
        remoteWrite: true,
        cacheDir,
        token: OWNER_TOKEN,
        allowedTokenOrigins: [remote.origin],
        typecheck: false,
        quiet: true,
      });
      try {
        expect(rwDev.twin.remoteWrite).toBe(true);
        const writeRes = await fetch(`${rwDev.origin}/api/server-action/twin-demo@0.0.1/cart/server/addCart`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sku: 'CAP-S', qty: 3 }),
        });
        expect(writeRes.status).toBe(200);
        expect(await writeRes.json()).toEqual({ ok: true });
        expect(remote.readRemoteCartRows()).toHaveLength(2);
        expect(remote.readRemoteCartRows()[1]).toMatchObject({ sku: 'CAP-S', qty: 3 });
      } finally {
        await rwDev.shutdown();
      }

      // 12. `--local-db` automatically uses local SQLite instead of remote HTTP DB (0 remote DB calls)
      const callsBeforeLocalDb = remote.auditLog.length;
      const localDbDev = await startDev({
        ...nodeBinding,
        root: appDir,
        port: await freePort(),
        site: remote.origin,
        localDb: true,
        cacheDir,
        token: OWNER_TOKEN,
        allowedTokenOrigins: [remote.origin],
        typecheck: false,
        quiet: true,
      });
      try {
        const bumpRes = await fetch(`${localDbDev.origin}/api/server-action/twin-demo@0.0.1/counter/server/bump`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key: 'local-k', step: 5 }),
        });
        expect(bumpRes.status).toBe(200);
        expect(await bumpRes.json()).toEqual({ key: 'local-k', count: 5 });
        const dbCalls = remote.auditLog.slice(callsBeforeLocalDb).filter((c) => c.pathname.includes('/capabilities/database/'));
        expect(dbCalls).toHaveLength(0);
      } finally {
        await localDbDev.shutdown();
      }

      // 13. Offline restart from ~/.mosetta/cache/ after remote server shuts down
      await remote.close();

      const offlineDev = await startDev({
        ...nodeBinding,
        root: appDir,
        port: await freePort(),
        cacheDir,
        typecheck: false,
        quiet: true,
      });
      try {
        expect(offlineDev.sandbox).toBe(false);
        expect(offlineDev.twin.offline).toBe(true);
        const offlineHtml = await (await fetch(`${offlineDev.origin}/`)).text();
        expect(offlineHtml).toContain('CATALOG_KIT_BANNER_FROM_CACHE');
        expect(offlineHtml).toContain('LOCAL_HERO_HMR_V2');
      } finally {
        await offlineDev.shutdown();
      }

      // 14. Explicit `--sandbox` forces offline palette sandbox even when linked
      const forcedSandbox = await startDev({
        ...nodeBinding,
        root: appDir,
        port: await freePort(),
        sandbox: true,
        typecheck: false,
        quiet: true,
      });
      try {
        expect(forcedSandbox.sandbox).toBe(true);
        expect(forcedSandbox.twin).toBeUndefined();
        const sbHtml = await (await fetch(`${forcedSandbox.origin}/`)).text();
        expect(sbHtml).toContain('Offline Sandbox');
      } finally {
        await forcedSandbox.shutdown();
      }
    } finally {
      await remote.close().catch(() => undefined);
    }
  }, COLD_BUILD_TIMEOUT * 2);
});
