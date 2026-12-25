// Integration test for PM-0121 project-centric `mosetta dev --site <url>`:
// verifies SHA-256 palette caching in MOSETTA_CACHE_DIR (~/.mosetta/cache/), offline restart from
// cache, local > remote override for both tile SSR (with HMR edit) and server actions, read-only
// remote snapshot + local SQLite/secrets isolation, lazy public/private media read-through + local
// uploads, served_by proxy, and `--sandbox` fallback.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { startDev } from '../../cli/src/dev.mjs';
import { initProject } from '../../cli/src/init.mjs';
import { staticBuild } from '../../cli/src/staticBuild.mjs';
import { sha256DigestOf } from '../../dev-runtime/src/twin/twinCache.ts';
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { freePort } from './harness/freePort.mjs';

const integrationRoot = fileURLToPath(new URL('../', import.meta.url));
const sharedModules = fileURLToPath(new URL('../node_modules', import.meta.url));
const tempDirs = [];

const PUB_ID = '11111111-1111-1111-1111-111111111111';
const PUB_INC = '22222222-2222-2222-2222-222222222222';
const PRIV_ID = '33333333-3333-3333-3333-333333333333';
const PRIV_INC = '44444444-4444-4444-4444-444444444444';
const PUB_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const PRIV_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);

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

async function buildRemoteKitDist() {
  const dir = makeTempDir('.twin-remote-kit-');
  const outDir = makeTempDir('.twin-remote-kit-dist-');
  fs.symlinkSync(sharedModules, path.join(dir, 'node_modules'));
  writeFiles(dir, {
    'package.json': JSON.stringify({
      name: 'remote-kit',
      version: '0.0.1',
      type: 'module',
      exports: {
        './main': './tiles/main/main.component.tsx',
        './banner': './tiles/banner/banner.component.tsx',
      },
      mosetta: { title: 'Remote Kit' },
      dependencies: {
        '@mosetta/react': 'workspace:*',
        '@mosetta/settings': 'workspace:*',
        react: '^19.0.0',
        'react-dom': '^19.0.0',
      },
    }, null, 2),
    'config.json': JSON.stringify({ namespace: 'remote-kit' }),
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
      '  return <div data-test-id="remote-banner">REMOTE_KIT_BANNER_FROM_CACHE</div>;',
      '}',
      'export default defineComponentSide({ Component: RemoteBanner });',
    ].join('\n'),
  });
  await staticBuild(dir, { ...nodeBinding, outDir, showcase: false });
  return outDir;
}

async function startMockRemoteSite({ remoteKitDist }) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const auditLog = [];

  const homeDoc = {
    id: 'home',
    reference: 'remote-kit@0.0.1/main',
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
      { id: 'b1', reference: 'remote-kit@0.0.1/banner', children: [] },
      { id: 'h1', reference: 'twin-demo@0.0.1/hero', settings: { heading: 'Snapshot Title' }, children: [] },
    ],
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', origin);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    auditLog.push({ method: req.method, pathname: url.pathname, body: bodyText });

    const json = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(payload));
    };

    if (url.pathname === '/__mosetta__/dev-twin' && req.method === 'GET') {
      return json(200, {
        version: 1,
        site: {
          id: 'proj_twin',
          subdomain: 'remote-demo',
          namespace: 'remote-demo',
          origin,
          publicOrigin: origin,
          platformOrigin: origin,
          apiOrigin: origin,
        },
        disabledDistributions: [],
        disabledExtensions: [],
        palettes: [
          { palette: 'remote-kit', source: 'remote-kit', publicBase: `${origin}/code/remote-kit/`, hasPrivateCode: true },
          { palette: 'twin-demo', source: 'remote-demo', publicBase: `${origin}/code/twin-demo/`, hasPrivateCode: true },
        ],
        servedServices: [{ brand: '@mosetta/assistant', publisher: origin }],
        declaredSecrets: [
          { scope: '/twin-demo', name: 'LOCAL_ONLY_KEY' },
          { scope: '/twin-demo', name: 'MISSING_REMOTE_KEY' },
        ],
        mediaBase: `${origin}/__mosetta__/media/resource/`,
      });
    }

    if (url.pathname.startsWith('/code/remote-kit/') && req.method === 'GET') {
      const rel = url.pathname.slice('/code/remote-kit/'.length);
      const filePath = path.join(remoteKitDist, 'public', rel);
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

    if (url.pathname.startsWith('/__mosetta__/dev-twin/code/remote-kit/') && req.method === 'GET') {
      const rel = url.pathname.slice('/__mosetta__/dev-twin/code/remote-kit/'.length);
      const filePath = path.join(remoteKitDist, 'private', rel);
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
    close: () => new Promise((resolve) => {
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

describe('project-centric mosetta dev --site <url> local site twin (PM-0121)', () => {
  it('runs a safe local twin with SHA-256 palette cache, offline restart, local > remote override, read-through media, and zero remote writes', async () => {
    const remoteKitDist = await buildRemoteKitDist();
    const remote = await startMockRemoteSite({ remoteKitDist });
    const cacheDir = makeTempDir('.twin-cache-');
    const appDir = makeTempDir('.twin-local-app-');

    try {
      // 1. Scaffold a thin palette repo linked directly via `--site <url>` (same flow as `create-mosetta --site <url>`)
      await initProject({
        dir: appDir,
        template: 'starter',
        name: 'twin-demo',
        site: remote.origin,
        yes: true,
        quiet: true,
      });
      fs.symlinkSync(sharedModules, path.join(appDir, 'node_modules'));

      // Customize local hero tile and add a local server action reading `.env.local` + SQLite
      const heroPath = path.join(appDir, 'tiles', 'hero', 'hero.component.tsx');
      const origHero = fs.readFileSync(heroPath, 'utf8');
      writeFiles(appDir, {
        '.env.local': 'LOCAL_ONLY_KEY=strictly-local-secret-value\n',
        'tiles/hero/hero.component.tsx': origHero.replace('</h1>', ' LOCAL_HERO_OVERRIDE_V1</h1>'),
        'tiles/secretCheck/secretCheckCommon.ts': [
          "import { ServerActionToken } from '@mosetta/server-action/core';",
          "export const checkToken = new ServerActionToken<Record<string, never>, { secret: string | null }>({ actionName: 'check' });",
        ].join('\n'),
        'tiles/secretCheck/secretCheck.server.ts': [
          "import { defineServerSide, DiInject, DiServerAction, SECRETS_TOKEN, ServerAction } from '@mosetta/server-action/server';",
          "import type { ICreateSchema, ISecrets } from '@mosetta/server-action/server';",
          "import { checkToken } from './secretCheckCommon';",
          "@DiServerAction(checkToken, { description: 'Read local secret', readOnly: true })",
          'class CheckAction extends ServerAction<Record<string, never>, { secret: string | null }> {',
          '  constructor(@DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets) { super(); }',
          '  authorize() { return true; }',
          '  createSchema({ builder }: ICreateSchema) { return builder.object({}); }',
          "  async action() { return { secret: await this.secrets.get('LOCAL_ONLY_KEY') }; }",
          '}',
          'export default defineServerSide({ services: [CheckAction] });',
        ].join('\n'),
      });
      const pkgPath = path.join(appDir, 'package.json');
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      expect(pkg.devDependencies['@mosetta/editor']).toBeUndefined();
      pkg.exports['./secretCheck'] = './tiles/secretCheck/secretCheck.server.ts';
      fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

      // 2. Start local twin against remote site
      const dev = await startDev({
        ...nodeBinding,
        root: appDir,
        port: await freePort(),
        site: remote.origin,
        cacheDir,
        token: 'dev-oauth-pass',
        allowedTokenOrigins: [remote.origin],
        typecheck: false,
        quiet: true,
      });

      try {
        expect(dev.sandbox).toBe(false);
        expect(dev.twin.offline).toBe(false);
        expect(dev.twin.skippedLocalPalettes).toContain('twin-demo');
        expect(dev.twin.releases.map((r) => r.palette)).toEqual(['remote-kit']);
        expect(dev.twin.secrets.present).toContain('LOCAL_ONLY_KEY');
        expect(dev.twin.secrets.missing.map((m) => m.name)).toContain('MISSING_REMOTE_KEY');
        expect(dev.twin.secretHints.join('\n')).toContain('MISSING_REMOTE_KEY');
        expect(dev.twin.secretHints.join('\n')).not.toContain('strictly-local-secret-value');

        // 3. SSR merges pre-built cached remote-kit + local override of twin-demo
        const ssrRes = await fetch(`${dev.origin}/`);
        expect(ssrRes.status).toBe(200);
        const ssrHtml = await ssrRes.text();
        expect(ssrHtml).toContain('REMOTE_KIT_BANNER_FROM_CACHE');
        expect(ssrHtml).toContain('LOCAL_HERO_OVERRIDE_V1');
        const loaderRes = await fetch(`${dev.origin}/__mosetta__/twin-code/remote-kit/remote-kit@0.0.1/main/loader.js`);
        expect(loaderRes.status).toBe(200);

        // 4. Local server actions run against isolated local SQLite and local `.env.local`
        const bumpRes = await fetch(`${dev.origin}/api/server-action/twin-demo@0.0.1/counter/server/bump`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key: 'twin-k', step: 3 }),
        });
        expect(bumpRes.status).toBe(200);
        expect(await bumpRes.json()).toEqual({ key: 'twin-k', count: 3 });

        const secretRes = await fetch(`${dev.origin}/api/server-action/twin-demo@0.0.1/secretCheck/server/check`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        expect(secretRes.status).toBe(200);
        expect(await secretRes.json()).toEqual({ secret: 'strictly-local-secret-value' });

        // 5. HMR live edit of local tile immediately overrides remote without restarting dev
        writeFiles(appDir, {
          'tiles/hero/hero.component.tsx': origHero.replace('</h1>', ' LOCAL_HERO_HMR_V2</h1>'),
        });
        await dev.builder.rebuild(true);
        const updatedHtml = await (await fetch(`${dev.origin}/`)).text();
        expect(updatedHtml).toContain('LOCAL_HERO_HMR_V2');
        expect(updatedHtml).toContain('REMOTE_KIT_BANNER_FROM_CACHE');

        // 6. Lazy read-through public & private media + local-only upload
        const pubRes = await fetch(`${dev.origin}/__mosetta__/media/resource/${PUB_ID}/${PUB_INC}`);
        expect(pubRes.status).toBe(200);
        expect(Buffer.from(await pubRes.arrayBuffer())).toEqual(PUB_PNG);

        const privAnon = await fetch(`${dev.origin}/__mosetta__/media/resource/${PRIV_ID}/${PRIV_INC}`);
        expect(privAnon.status).toBe(401);

        const loginRes = await fetch(dev.browserLink, { redirect: 'manual' });
        expect(loginRes.status).toBe(303);
        const cookie = loginRes.headers.get('set-cookie').split(';')[0];

        const privAuthed = await fetch(`${dev.origin}/__mosetta__/media/resource/${PRIV_ID}/${PRIV_INC}`, {
          headers: { cookie, 'sec-fetch-site': 'same-origin' },
        });
        expect(privAuthed.status).toBe(200);
        expect(Buffer.from(await privAuthed.arrayBuffer())).toEqual(PRIV_PNG);

        const remoteCallsBeforeLocalUpload = remote.auditLog.length;
        const upStart = await fetch(`${dev.origin}/__mosetta__/media/upload`, {
          method: 'POST',
          headers: { cookie, origin: dev.origin, 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'new-local.png', type: 'image/png' }),
        });
        expect(upStart.status).toBe(200);
        const { ticket, upload } = await upStart.json();
        expect((await fetch(upload.url, { method: 'PUT', body: PUB_PNG })).status).toBe(200);
        const upDone = await fetch(`${dev.origin}/__mosetta__/media/complete`, {
          method: 'POST',
          headers: { cookie, origin: dev.origin, 'content-type': 'application/json' },
          body: JSON.stringify({ ticket, isPublic: true }),
        });
        const uploaded = await upDone.json();
        expect((await fetch(`${dev.origin}${uploaded.reference}`)).status).toBe(200);
        expect(remote.auditLog.length).toBe(remoteCallsBeforeLocalUpload);

        // 7. served_by service proxy forwards to live service with OAuth token
        const proxyRes = await fetch(`${dev.origin}/api/server-action/@mosetta/assistant@0.0.1/chat/server/ask`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: 'hi' }),
        });
        expect(proxyRes.status).toBe(200);
        expect(await proxyRes.json()).toEqual({ ok: true, from: 'live-served-by', hasAuth: true });

        // 8. Verify strict read-only audit on remote server (zero writes, zero remote secrets reads)
        const nonProxyCalls = remote.auditLog.filter((c) => !c.pathname.startsWith('/api/server-action/@mosetta/assistant'));
        for (const call of nonProxyCalls) {
          expect(call.pathname).not.toContain('/secrets');
          if (call.method !== 'GET' && call.method !== 'HEAD') {
            expect(call.pathname).toBe('/mcp');
            const parsed = JSON.parse(call.body);
            expect(['list_pages', 'read_page', 'list_media', 'read_media', 'list_scopes', 'list_blocks']).toContain(parsed.params.name);
          }
        }
      } finally {
        await dev.shutdown();
      }

      // 9. Shut down remote server completely and verify auto-detected offline restart from ~/.mosetta/cache/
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
        expect(offlineHtml).toContain('REMOTE_KIT_BANNER_FROM_CACHE');
        expect(offlineHtml).toContain('LOCAL_HERO_HMR_V2');

        // Cached media also survives offline restart
        const cachedPub = await fetch(`${offlineDev.origin}/__mosetta__/media/resource/${PUB_ID}/${PUB_INC}`);
        expect(cachedPub.status).toBe(200);
        expect(Buffer.from(await cachedPub.arrayBuffer())).toEqual(PUB_PNG);
      } finally {
        await offlineDev.shutdown();
      }

      // 10. Explicit `--sandbox` still forces offline palette sandbox even when linked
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
