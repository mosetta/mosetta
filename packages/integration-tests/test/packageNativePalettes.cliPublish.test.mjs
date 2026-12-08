// Covered actions: @action:api.code.plan @action:api.code.push @action:api.code.draft @action:api.code.drafts
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { parseTar } from '@mosetta/tar';
import { afterEach, describe, expect, it } from 'vitest';
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import { freePort } from './harness/freePort.mjs';
import { startS3Fake } from './harness/s3Fake.mjs';
import {
  HOST_URL_RE,
  LEGACY_MANIFEST_NAME,
  LEGACY_MODULES_DIR,
  LEGACY_NS_RE,
  componentSource,
  createPalettePackage,
  createTempTracker,
  listFilesRecursive,
  readJson,
  runMosettaCli,
  serverSource,
  stylesSource,
  writeFiles,
} from './helpers/packageNativePalettesHarness.mjs';
import { serveThreeTierCatalog, threeTierFiles } from './helpers/threeTierFixture.mjs';

const tracker = createTempTracker();
const closers = [];

afterEach(async () => {
  while (closers.length > 0) {
    const close = closers.pop();
    if (close) await close();
  }
  tracker.cleanup();
});

function isolatedCliEnv(overrides = {}) {
  const env = { ...process.env };
  delete env.CI;
  for (const key of Object.keys(env)) {
    if (key.startsWith('MOSETTA_')) delete env[key];
  }
  return { ...env, ...overrides };
}

function makeProgramJwt({ issuer, expOffsetSec = 3600 } = {}) {
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'mosetta-access+jwt' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    v: 1,
    iss: issuer,
    kind: 'program',
    sub: 'cli-e2e',
    exp: Math.floor(Date.now() / 1000) + expOffsetSec,
  })).toString('base64url');
  return `${header}.${payload}.sig_e2e_test`;
}

function parseTarEntries(buffer) {
  const out = {};
  for (const entry of parseTar(new Uint8Array(buffer))) {
    out[entry.name] = Buffer.from(entry.data);
  }
  return out;
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function extractInlineScripts(html) {
  const scripts = [];
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = scriptRe.exec(html)) !== null) {
    const attrs = match[1] ?? '';
    if (/type\s*=\s*["']application\/json["']/i.test(attrs)) continue;
    scripts.push(match[2] ?? '');
  }
  return scripts;
}

function lastJsonLine(stdout) {
  const lines = String(stdout ?? '').trim().split(/\r?\n/).reverse();
  const candidate = lines.find((line) => line.trim().startsWith('{')) ?? stdout;
  return JSON.parse(candidate);
}

function handleOAuthRoute({ pathname, method, origin, issuer, sites, res, rawBody }) {
  if (method === 'GET' && pathname === '/.well-known/oauth-protected-resource/mcp') {
    sendJson(res, 200, { resource: `${origin}/mcp`, authorization_servers: [issuer] });
    return true;
  }
  if (method === 'GET' && pathname === '/.well-known/oauth-authorization-server') {
    sendJson(res, 200, {
      issuer,
      token_endpoint: `${issuer}/token`,
      registration_endpoint: `${issuer}/register`,
      device_authorization_endpoint: `${issuer}/device_authorization`,
      grant_types_supported: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:device_code'],
      code_challenge_methods_supported: ['S256'],
    });
    return true;
  }
  if (method === 'POST' && pathname === '/register') {
    sendJson(res, 201, { client_id: 'cli-e2e-client' });
    return true;
  }
  if (method === 'POST' && pathname === '/device_authorization') {
    const userCode = 'BCDE-FGHJ';
    sendJson(res, 200, {
      device_code: 'd'.repeat(43),
      user_code: userCode,
      verification_uri: `${issuer}/device`,
      verification_uri_complete: `${issuer}/device?user_code=${userCode}`,
      expires_in: 60,
      interval: 5,
    });
    return true;
  }
  if (method === 'POST' && pathname === '/token') {
    const nowSec = Math.floor(Date.now() / 1000);
    sendJson(res, 200, {
      token_type: 'Bearer',
      access_token: makeProgramJwt({ issuer }),
      refresh_token: 'r'.repeat(43),
      expires_in: 600,
      session_expires_at: nowSec + 86_400,
    });
    return true;
  }
  if (method === 'POST' && pathname === '/mcp') {
    const rpc = JSON.parse(rawBody.toString('utf8'));
    if (rpc?.params?.name === 'list_sites') {
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id: rpc.id,
        result: { content: [{ type: 'text', text: JSON.stringify(sites) }] },
      });
      return true;
    }
  }
  return false;
}

function handleCodeAndPaletteRoute({ req, res, pathname, origin, rawBody, state, record }) {
  const releasedMatch = /^\/v1\/palettes\/(.+)\/released$/.exec(pathname);
  if (req.method === 'GET' && releasedMatch) {
    const decodedPkg = decodeURIComponent(releasedMatch[1]);
    record.decodedPkg = decodedPkg;
    sendJson(res, 200, {
      ok: true,
      brand: decodedPkg,
      released: state.releasedIds,
      nextVersion: state.nextVersion,
      ...(state.remotePaletteId ? { paletteId: state.remotePaletteId } : {}),
    });
    return true;
  }

  const codeMatch = /^\/v1\/code\/(.+)\/(plan|push|draft)$/.exec(pathname);
  if (req.method === 'POST' && codeMatch) {
    const decodedTarget = decodeURIComponent(codeMatch[1]);
    const action = codeMatch[2];
    record.decodedTarget = decodedTarget;
    record.action = action;

    if (action === 'plan') {
      const jsonBody = JSON.parse(rawBody.toString('utf8'));
      record.jsonBody = jsonBody;
      const fresh = (jsonBody.files?.public ?? []).map((f) => f.key);
      sendJson(res, 200, {
        ok: true,
        fresh,
        same: 0,
        rebuilt: 0,
        kept: 0,
        conflicts: state.conflicts,
        need: { public: fresh, private: (jsonBody.files?.private ?? []).map((f) => f.key) },
        ...(state.remotePaletteId ? { paletteId: state.remotePaletteId } : {}),
      });
      return true;
    }

    const tarEntries = parseTarEntries(rawBody);
    record.tarEntries = tarEntries;
    const releaseManifest = tarEntries['release.json']
      ? JSON.parse(tarEntries['release.json'].toString('utf8'))
      : {};
    record.releaseManifest = releaseManifest;

    if (action === 'push') {
      sendJson(res, 200, {
        ok: true,
        release: {
          id: 'rel-e2e-1',
          fresh: (releaseManifest.files?.public ?? []).map((f) => f.key),
          uploaded: {
            public: Object.keys(tarEntries).filter((k) => k.startsWith('public/')).length,
            private: Object.keys(tarEntries).filter((k) => k.startsWith('private/')).length,
          },
        },
        ...(state.remotePaletteId ? { paletteId: state.remotePaletteId } : {}),
      });
      return true;
    }

    const channel = releaseManifest.provenance?.channel ?? 'local';
    const draftId = `${channel}-v1`;
    const pkgName = decodedTarget.replace(/^palettes\//, '');
    const version = releaseManifest.files?.public?.[0]?.key?.match(/@(\d+\.\d+\.\d+)\//)?.[1]
      ?? state.nextVersion
      ?? '0.1.0';
    sendJson(res, 200, {
      ok: true,
      draft: {
        id: draftId,
        channel,
        revision: 1,
        version,
        blocks: [],
      },
      look: `${origin}/?previewOverride=${encodeURIComponent(`${pkgName}:${draftId}`)}`,
      ...(state.remotePaletteId ? { paletteId: state.remotePaletteId } : {}),
    });
    return true;
  }
  return false;
}

async function startMockHostServer({
  sites = [],
  releasedIds = [],
  nextVersion = '0.1.1',
  remotePaletteId = null,
  conflicts = [],
  authServerOrigin = null,
} = {}) {
  const requests = [];
  const state = { sites, releasedIds, nextVersion, remotePaletteId, conflicts };
  let origin = '';

  const server = http.createServer(async (req, res) => {
    const rawBody = await readRequestBody(req);
    const parsedUrl = new URL(req.url ?? '/', origin);
    const record = {
      method: req.method,
      url: req.url,
      pathname: parsedUrl.pathname,
      headers: { ...req.headers },
      decodedPkg: null,
      decodedTarget: null,
      action: null,
      jsonBody: null,
      tarEntries: null,
      releaseManifest: null,
    };
    requests.push(record);

    const issuer = authServerOrigin ?? origin;
    if (handleOAuthRoute({ pathname: parsedUrl.pathname, method: req.method, origin, issuer, sites, res, rawBody })) {
      return;
    }
    if (handleCodeAndPaletteRoute({ req, res, pathname: parsedUrl.pathname, origin, rawBody, state, record })) {
      return;
    }
    sendJson(res, 404, { ok: false, error: { message: `Unhandled route: ${req.method} ${parsedUrl.pathname}` } });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  const close = () => new Promise((resolve) => server.close(resolve));
  closers.push(close);
  return { origin, requests, close };
}

function buildDistFixtures(rootDir, pkgName, version, tileName = 'card') {
  const id = `${pkgName}@${version}/${tileName}/component`;
  const tileBase = tileName.split('/').pop();
  const key = `${pkgName}@${version}/${tileName}/${tileBase}.component.js`;
  const js = `globalThis.__mosetta__=${JSON.stringify(id)};`;
  const entity = {
    id,
    reference: { namespace: pkgName, name: tileName, type: 'component', version },
    dependencies: [],
    assets: [],
    integrity: `sha256-${crypto.createHash('sha256').update(js).digest('base64')}`,
  };
  const fileMap = { [`dist/public/${key}`]: js };
  for (const [rel, body] of threeTierFiles([entity])) fileMap[`dist/public/${rel}`] = body;
  for (const [rel, body] of threeTierFiles([])) fileMap[`dist/private/${rel}`] = body;
  writeFiles(rootDir, fileMap);
}

describe('Feature 8: External publish config (.mosetta/publish.json, env, CLI flags)', () => {
  describe('Tier 1: Core login, link, push, env/flag overrides, doctor & build shells', () => {
    it('T1.1 mosetta login saves OAuth credential in MOSETTA_CONFIG_DIR and links .mosetta/publish.json without creating legacy manifest or mutating package.json', async () => {
      const rootDir = tracker.makeTempDir('pnp-f8-login-');
      const cfgDir = tracker.makeTempDir('pnp-f8-cfg-');
      const host = await startMockHostServer({
        sites: [{ site: 'login-site', namespace: 'login-site' }],
      });

      createPalettePackage(rootDir, {
        name: '@acme/login-site',
        version: '0.1.0',
        exports: { './hero': './tiles/hero/hero.component.tsx' },
        mosetta: { title: 'Login Site' },
        fileMap: {
          '.gitignore': '.mosetta/\n',
          'tiles/hero/hero.component.tsx': componentSource('LoginHero'),
        },
      });
      const pkgBefore = fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8');

      const res = await runMosettaCli(
        ['login', '--root', rootDir, '--cabinet', host.origin, '--api', host.origin, '--no-browser'],
        { cwd: rootDir, env: isolatedCliEnv({ MOSETTA_CONFIG_DIR: cfgDir }) },
      );
      expect(res.status, res.stderr || res.stdout).toBe(0);

      const oauthFiles = listFilesRecursive(path.join(cfgDir, 'oauth-v1')).filter((f) => f.endsWith('.json'));
      expect(oauthFiles).toHaveLength(1);
      const credStat = fs.statSync(path.join(cfgDir, 'oauth-v1', oauthFiles[0]));
      expect(credStat.mode & 0o777).toBe(0o600);

      const publishCfg = readJson(path.join(rootDir, '.mosetta', 'publish.json'));
      expect(publishCfg.targets?.default?.cabinet).toBe(host.origin);
      expect(publishCfg.targets?.default?.api).toBe(host.origin);
      expect(publishCfg.targets?.default?.project).toBe('login-site');
      expect(publishCfg.targets?.default?.target).toContain('@acme/login-site');

      expect(fs.existsSync(path.join(rootDir, LEGACY_MANIFEST_NAME))).toBe(false);
      expect(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')).toBe(pkgBefore);
      expect(HOST_URL_RE.test(pkgBefore)).toBe(false);
    }, COLD_BUILD_TIMEOUT);

    it('T1.2 mosetta link creates and updates multiple named targets (default, stage) in .mosetta/publish.json', async () => {
      const rootDir = tracker.makeTempDir('pnp-f8-link-');
      const cfgDir = tracker.makeTempDir('pnp-f8-link-cfg-');
      const host = await startMockHostServer({
        sites: [{ site: 'docs', namespace: 'docs' }],
      });
      const token = makeProgramJwt({ issuer: host.origin });

      createPalettePackage(rootDir, {
        name: '@acme/docs',
        version: '0.2.0',
        exports: { './guide': './tiles/guide/guide.component.tsx' },
        mosetta: { title: 'Docs' },
        fileMap: { 'tiles/guide/guide.component.tsx': componentSource('Guide') },
      });
      const pkgBefore = fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8');
      const env = isolatedCliEnv({
        MOSETTA_CONFIG_DIR: cfgDir,
        MOSETTA_TOKEN: token,
        MOSETTA_AUTH_ORIGINS: host.origin,
      });

      const first = await runMosettaCli(
        ['link', '--root', rootDir, '--cabinet', host.origin, '--api', host.origin, '--project', 'docs'],
        { cwd: rootDir, env },
      );
      expect(first.status, first.stderr || first.stdout).toBe(0);

      const second = await runMosettaCli(
        [
          'link',
          '--root',
          rootDir,
          '--target',
          'stage',
          '--cabinet',
          host.origin,
          '--api',
          host.origin,
          '--project',
          'docs-stage',
          '--target-path',
          'palettes/@acme/docs',
          '--palette-id',
          'pal_stage_123',
        ],
        { cwd: rootDir, env },
      );
      expect(second.status, second.stderr || second.stdout).toBe(0);

      const publishCfg = readJson(path.join(rootDir, '.mosetta', 'publish.json'));
      expect(publishCfg.targets?.default).toMatchObject({
        cabinet: host.origin,
        api: host.origin,
        project: 'docs',
        target: 'palettes/@acme/docs',
      });
      expect(publishCfg.targets?.stage).toMatchObject({
        cabinet: host.origin,
        api: host.origin,
        project: 'docs-stage',
        target: 'palettes/@acme/docs',
        paletteId: 'pal_stage_123',
      });
      expect(fs.existsSync(path.join(rootDir, LEGACY_MANIFEST_NAME))).toBe(false);
      expect(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')).toBe(pkgBefore);
    });

    it('T1.3 mosetta push --draft --json reads .mosetta/publish.json, builds with nextVersion in memory, uploads canonical tar, and emits <pkg>:<draft>', async () => {
      const rootDir = tracker.makeTempDir('pnp-f8-draft-');
      const cfgDir = tracker.makeTempDir('pnp-f8-draft-cfg-');
      const host = await startMockHostServer({
        releasedIds: ['@acme/shop@1.0.0/__palette__/distribution'],
        nextVersion: '1.0.1',
      });
      const token = makeProgramJwt({ issuer: host.origin });

      createPalettePackage(rootDir, {
        name: '@acme/shop',
        version: '1.0.0',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: { './hero': './tiles/hero/hero.component.tsx' },
        mosetta: { title: 'Acme Shop' },
        fileMap: {
          'tiles/hero/hero.component.tsx': componentSource('ShopHero'),
          '.mosetta/publish.json': JSON.stringify({
            targets: {
              default: {
                cabinet: host.origin,
                api: host.origin,
                authOrigins: [host.origin],
                target: 'palettes/@acme/shop',
                project: 'shop',
                paletteId: 'pal_shop_local',
              },
            },
          }, null, 2),
        },
      });

      const res = await runMosettaCli(
        [
          'push',
          '--root',
          rootDir,
          '--draft',
          '--channel',
          'pr-42',
          '--source',
          'github-pr',
          '--title',
          'Hero',
          '--url',
          'https://example.test/pr/42',
          '--no-typecheck',
          '--json',
        ],
        {
          cwd: rootDir,
          env: isolatedCliEnv({
            MOSETTA_CONFIG_DIR: cfgDir,
            MOSETTA_TOKEN: token,
            MOSETTA_AUTH_ORIGINS: host.origin,
          }),
        },
      );
      expect(res.status, res.stderr || res.stdout).toBe(0);

      const json = lastJsonLine(res.stdout);
      expect(json.draft).toBe('pr-42-v1');
      expect(json.channel).toBe('pr-42');
      expect(json.version).toBe('1.0.1');
      expect(json.override).toBe('@acme/shop:pr-42-v1');
      expect(typeof json.look).toBe('string');

      const releasedReq = host.requests.find((r) => r.method === 'GET' && r.pathname.endsWith('/released'));
      expect(releasedReq?.decodedPkg).toBe('@acme/shop');

      const draftReq = host.requests.find((r) => r.action === 'draft');
      expect(draftReq?.decodedTarget).toBe('palettes/@acme/shop');
      expect(draftReq?.headers['x-mosetta-project']).toBe('shop');
      expect(draftReq?.headers['x-mosetta-palette-id']).toBe('pal_shop_local');

      const tarKeys = Object.keys(draftReq?.tarEntries ?? {});
      expect(tarKeys).toContain('release.json');
      expect(tarKeys.some((k) => k === 'public/@acme/shop@1.0.1/hero/hero.component.js')).toBe(true);
      expect(LEGACY_NS_RE.test(JSON.stringify(draftReq?.releaseManifest ?? {}))).toBe(false);
      expect(draftReq?.releaseManifest?.provenance).toMatchObject({
        channel: 'pr-42',
        source: 'github-pr',
        title: 'Hero',
        url: 'https://example.test/pr/42',
      });
      expect(readJson(path.join(rootDir, 'package.json')).version).toBe('1.0.0');
    }, COLD_BUILD_TIMEOUT);

    it('T1.4 File-free mosetta push & mosetta push --draft work purely via MOSETTA_* env vars with zero .mosetta/publish.json on disk', async () => {
      const rootDir = tracker.makeTempDir('pnp-f8-env-only-');
      const cfgDir = tracker.makeTempDir('pnp-f8-env-cfg-');
      const host = await startMockHostServer({ nextVersion: '1.2.1' });
      const token = makeProgramJwt({ issuer: host.origin });

      createPalettePackage(rootDir, {
        name: '@acme/ci-kit',
        version: '1.2.0',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: { './card': './tiles/card/card.component.tsx' },
        mosetta: { title: 'CI Kit' },
        fileMap: { 'tiles/card/card.component.tsx': componentSource('CiCard') },
      });
      const pkgBefore = fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8');

      const env = isolatedCliEnv({
        MOSETTA_CONFIG_DIR: cfgDir,
        MOSETTA_CABINET: host.origin,
        MOSETTA_API: host.origin,
        MOSETTA_TARGET: 'palettes/@acme/ci-kit',
        MOSETTA_PROJECT: 'ci-proj',
        MOSETTA_PALETTE_ID: 'pal_ci_001',
        MOSETTA_AUTH_ORIGINS: host.origin,
        MOSETTA_TOKEN: token,
      });

      const releaseRes = await runMosettaCli(
        ['push', '--root', rootDir, '--no-typecheck', '--json'],
        { cwd: rootDir, env },
      );
      expect(releaseRes.status, releaseRes.stderr || releaseRes.stdout).toBe(0);

      const draftRes = await runMosettaCli(
        ['push', '--root', rootDir, '--draft', '--channel', 'pr-99', '--no-typecheck', '--no-build', '--json'],
        { cwd: rootDir, env },
      );
      expect(draftRes.status, draftRes.stderr || draftRes.stdout).toBe(0);

      for (const action of ['plan', 'push', 'draft']) {
        const req = host.requests.find((r) => r.action === action);
        expect(req, `missing ${action} call`).toBeTruthy();
        expect(req?.decodedTarget).toBe('palettes/@acme/ci-kit');
        expect(req?.headers.authorization).toBe(`Bearer ${token}`);
        expect(req?.headers['x-mosetta-project']).toBe('ci-proj');
        expect(req?.headers['x-mosetta-palette-id']).toBe('pal_ci_001');
      }

      expect(fs.existsSync(path.join(rootDir, '.mosetta', 'publish.json'))).toBe(false);
      expect(fs.existsSync(path.join(rootDir, LEGACY_MANIFEST_NAME))).toBe(false);
      expect(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')).toBe(pkgBefore);
    }, COLD_BUILD_TIMEOUT);

    it('T1.5 CLI flags (--cabinet, --api, --target-path, --project, --palette-id, --auth-origin) work file-free and override both MOSETTA_* env and .mosetta/publish.json', async () => {
      const deadPort = await freePort();
      const deadOrigin = `http://127.0.0.1:${deadPort}`;
      const liveHost = await startMockHostServer();
      const token = makeProgramJwt({ issuer: liveHost.origin });

      // Case A: file + env point to deadPort, CLI flags override to liveHost
      const dirA = tracker.makeTempDir('pnp-f8-flags-a-');
      const cfgA = tracker.makeTempDir('pnp-f8-flags-cfga-');
      createPalettePackage(dirA, {
        name: '@acme/override-app',
        version: '0.5.0',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: { './tile': './tiles/tile/tile.component.tsx' },
        mosetta: { title: 'Override App' },
        fileMap: {
          'tiles/tile/tile.component.tsx': componentSource('OverrideTile'),
          '.mosetta/publish.json': JSON.stringify({
            targets: {
              default: {
                cabinet: deadOrigin,
                api: deadOrigin,
                authOrigins: [deadOrigin],
                target: 'palettes/@acme/wrong',
                project: 'file-proj',
                paletteId: 'pal_file_wrong',
              },
            },
          }),
        },
      });
      const pkgBeforeA = fs.readFileSync(path.join(dirA, 'package.json'), 'utf8');

      const cliArgs = [
        'push',
        '--no-typecheck',
        '--json',
        '--cabinet',
        liveHost.origin,
        '--api',
        liveHost.origin,
        '--target-path',
        'palettes/@acme/override-app',
        '--project',
        'live-proj',
        '--palette-id',
        'pal_cli_override',
        '--auth-origin',
        liveHost.origin,
      ];

      const resA = await runMosettaCli(
        [...cliArgs, '--root', dirA],
        {
          cwd: dirA,
          env: isolatedCliEnv({
            MOSETTA_CONFIG_DIR: cfgA,
            MOSETTA_CABINET: deadOrigin,
            MOSETTA_API: deadOrigin,
            MOSETTA_TARGET: 'palettes/@acme/env-wrong',
            MOSETTA_PROJECT: 'env-proj',
            MOSETTA_PALETTE_ID: 'pal_env_wrong',
            MOSETTA_AUTH_ORIGINS: deadOrigin,
            MOSETTA_TOKEN: token,
          }),
        },
      );
      expect(resA.status, resA.stderr || resA.stdout).toBe(0);
      expect(fs.readFileSync(path.join(dirA, 'package.json'), 'utf8')).toBe(pkgBeforeA);

      // Case B: file-free with zero target env vars
      const dirB = tracker.makeTempDir('pnp-f8-flags-b-');
      createPalettePackage(dirB, {
        name: '@acme/override-app',
        version: '0.5.0',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: { './tile': './tiles/tile/tile.component.tsx' },
        mosetta: { title: 'Override App B' },
        fileMap: { 'tiles/tile/tile.component.tsx': componentSource('OverrideTileB') },
      });

      const resB = await runMosettaCli(
        [...cliArgs, '--root', dirB],
        {
          cwd: dirB,
          env: isolatedCliEnv({
            MOSETTA_CONFIG_DIR: cfgA,
            MOSETTA_TOKEN: token,
          }),
        },
      );
      expect(resB.status, resB.stderr || resB.stdout).toBe(0);
      expect(fs.existsSync(path.join(dirB, '.mosetta', 'publish.json'))).toBe(false);

      const pushCalls = liveHost.requests.filter((r) => r.action === 'push');
      expect(pushCalls).toHaveLength(2);
      for (const call of pushCalls) {
        expect(call.decodedTarget).toBe('palettes/@acme/override-app');
        expect(call.headers['x-mosetta-project']).toBe('live-proj');
        expect(call.headers['x-mosetta-palette-id']).toBe('pal_cli_override');
      }
    }, COLD_BUILD_TIMEOUT);

    it('T1.6 mosetta doctor --offline --json passes for a valid package-native palette without legacy manifest', async () => {
      const rootDir = tracker.makeTempDir('pnp-f8-doctor-');
      const cfgDir = tracker.makeTempDir('pnp-f8-doctor-cfg-');
      const origin = 'https://platform.example.test';
      const token = makeProgramJwt({ issuer: origin });

      createPalettePackage(rootDir, {
        name: '@acme/healthy',
        version: '0.1.0',
        exports: { './card': './tiles/card/card.component.tsx' },
        mosetta: { title: 'Healthy Palette' },
        fileMap: {
          '.git/HEAD': 'ref: refs/heads/main\n',
          '.gitignore': '.mosetta/\n',
          'tiles/card/card.component.tsx': componentSource('HealthyCard'),
          '.mosetta/publish.json': JSON.stringify({
            targets: {
              default: {
                cabinet: origin,
                api: origin,
                authOrigins: [origin],
                target: 'palettes/@acme/healthy',
                project: 'healthy',
                paletteId: 'pal_healthy_01',
              },
            },
          }),
        },
      });
      buildDistFixtures(rootDir, '@acme/healthy', '0.1.0', 'card');

      const res = await runMosettaCli(
        ['doctor', '--root', rootDir, '--offline', '--json'],
        {
          cwd: rootDir,
          env: isolatedCliEnv({
            MOSETTA_CONFIG_DIR: cfgDir,
            MOSETTA_TOKEN: token,
            MOSETTA_AUTH_ORIGINS: origin,
          }),
        },
      );
      expect(res.status, res.stderr || res.stdout).toBe(0);
      const report = lastJsonLine(res.stdout);
      expect(report.ok).toBe(true);
      expect(Array.isArray(report.checks)).toBe(true);
      expect(report.checks.some((c) => c.id === 'node' && c.status === 'pass')).toBe(true);
      expect(report.checks.some((c) => c.id === 'package' && c.status === 'pass')).toBe(true);
      expect(report.checks.some((c) => c.id === 'publish' && c.status === 'pass')).toBe(true);
      expect(report.checks.some((c) => c.id === 'build' && c.status === 'pass')).toBe(true);
      expect(report.checks.some((c) => c.status === 'fail')).toBe(false);
    });

    it('T1.7 mosetta build (showcaseHtml) and mosetta build --spa (spaBuild) emit canonical <pkg>@<ver>/<tile>/<facet> + deps/ shells without legacy ns or modules dir', async () => {
      const dirA = tracker.makeTempDir('pnp-f8-showcase-');
      const outA = tracker.makeTempDir('pnp-f8-showcase-out-');
      createPalettePackage(dirA, {
        name: '@acme/showcase-kit',
        version: '0.3.0',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: { './banner': './tiles/banner/banner.component.tsx' },
        mosetta: { title: 'Showcase Kit' },
        fileMap: {
          'tiles/banner/banner.component.tsx': componentSource('ShowcaseBanner'),
        },
      });

      const resA = await runMosettaCli(
        ['build', '--root', dirA, '--out', outA, '--no-typecheck', '--standalone'],
        { cwd: dirA, env: isolatedCliEnv() },
      );
      expect(resA.status, resA.stderr || resA.stdout).toBe(0);
      const showcaseHtml = fs.readFileSync(path.join(outA, 'public', 'index.html'), 'utf8');
      expect(showcaseHtml).toContain('id="showcaseConfig"');
      for (const script of extractInlineScripts(showcaseHtml)) {
        expect(() => new vm.Script(script)).not.toThrow();
        expect(LEGACY_NS_RE.test(script)).toBe(false);
        expect(script).not.toContain(`/${LEGACY_MODULES_DIR}/`);
      }

      const tileHostServer = http.createServer((req, res) => {
        const rel = (req.url ?? '').replace(/^\/projects\/platform\//, '');
        if (req.method === 'GET' && serveThreeTierCatalog(req, res, rel, null, [])) {
          return;
        }
        sendJson(res, 404, { ok: false });
      });
      await new Promise((resolve) => tileHostServer.listen(0, '127.0.0.1', resolve));
      closers.push(() => new Promise((resolve) => tileHostServer.close(resolve)));
      const tileHostOrigin = `http://127.0.0.1:${tileHostServer.address().port}/projects/platform`;

      const dirB = tracker.makeTempDir('pnp-f8-spa-');
      const outB = tracker.makeTempDir('pnp-f8-spa-out-');
      createPalettePackage(dirB, {
        name: '@acme/spa-site',
        version: '0.4.0',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: {
          './page': './tiles/page/page.component.tsx',
          './api': './tiles/api/api.server.ts',
        },
        mosetta: { title: 'SPA Site' },
        fileMap: {
          'tiles/page/page.component.tsx': componentSource('SpaPage'),
          'tiles/api/api.server.ts': serverSource('spaPing'),
          'pages/home/page.json': JSON.stringify({ scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published' } }),
          'pages/home/versions/1.json': JSON.stringify({
            id: 'home',
            reference: '@acme/spa-site@0.4.0/page',
            pattern: '/',
            settings: {},
            children: [],
          }),
          'pages/item/page.json': JSON.stringify({ scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published' } }),
          'pages/item/versions/1.json': JSON.stringify({
            id: 'item',
            reference: '@acme/spa-site@0.4.0/page',
            pattern: '/items/{id}',
            settings: {},
            children: [],
          }),
        },
      });

      const resB = await runMosettaCli(
        [
          'build',
          '--root',
          dirB,
          '--out',
          outB,
          '--no-typecheck',
          '--standalone',
          '--spa',
          '--tile-host',
          `platform=${tileHostOrigin}`,
        ],
        { cwd: dirB, env: isolatedCliEnv() },
      );
      expect(resB.status, resB.stderr || resB.stdout).toBe(0);
      expect(fs.existsSync(path.join(outB, 'private'))).toBe(false);

      const spaConfig = readJson(path.join(outB, 'public', 'spa-config.json'));
      expect(spaConfig.format).toBe('mosetta-spa-v1');
      expect(spaConfig.tileHosts?.platform).toBe(`${tileHostOrigin}/`);

      const spaHtml = fs.readFileSync(path.join(outB, 'public', 'index.html'), 'utf8');
      for (const script of extractInlineScripts(spaHtml)) {
        expect(() => new vm.Script(script)).not.toThrow();
        expect(LEGACY_NS_RE.test(script)).toBe(false);
        expect(script).not.toContain(`/${LEGACY_MODULES_DIR}/`);
      }
    }, COLD_BUILD_TIMEOUT);
  });

  describe('Tier 2: Precedence, resync, fail-closed errors, S3 deploy, doctor diagnostics & version bump', () => {
    it('T2.1 Env overrides .mosetta/publish.json (middle precedence tier) and --target selects non-default target', async () => {
      const deadPort = await freePort();
      const deadOrigin = `http://127.0.0.1:${deadPort}`;
      const liveHost = await startMockHostServer();
      const token = makeProgramJwt({ issuer: liveHost.origin });

      const rootDir = tracker.makeTempDir('pnp-f8-precedence-');
      const cfgDir = tracker.makeTempDir('pnp-f8-prec-cfg-');
      createPalettePackage(rootDir, {
        name: '@acme/staged',
        version: '0.2.0',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: { './card': './tiles/card/card.component.tsx' },
        mosetta: { title: 'Staged Palette' },
        fileMap: {
          'tiles/card/card.component.tsx': componentSource('StagedCard'),
          '.mosetta/publish.json': JSON.stringify({
            targets: {
              default: {
                cabinet: deadOrigin,
                api: deadOrigin,
                authOrigins: [deadOrigin],
                target: 'palettes/@acme/default-unused',
                project: 'default-unused',
              },
              stage: {
                cabinet: liveHost.origin,
                api: liveHost.origin,
                authOrigins: [liveHost.origin],
                target: 'palettes/@acme/staged',
                project: 'file-proj',
                paletteId: 'pal_file_1',
              },
            },
          }),
        },
      });

      const res = await runMosettaCli(
        ['push', '--root', rootDir, '--target', 'stage', '--dry-run', '--no-typecheck', '--json'],
        {
          cwd: rootDir,
          env: isolatedCliEnv({
            MOSETTA_CONFIG_DIR: cfgDir,
            MOSETTA_PROJECT: 'env-proj',
            MOSETTA_PALETTE_ID: 'pal_env_2',
            MOSETTA_TOKEN: token,
            MOSETTA_AUTH_ORIGINS: liveHost.origin,
          }),
        },
      );
      expect(res.status, res.stderr || res.stdout).toBe(0);
      const output = lastJsonLine(res.stdout);
      expect(output.dryRun).toBe(true);

      const planCall = liveHost.requests.find((r) => r.action === 'plan');
      expect(planCall?.decodedTarget).toBe('palettes/@acme/staged');
      expect(planCall?.headers['x-mosetta-project']).toBe('env-proj');
      expect(planCall?.headers['x-mosetta-palette-id']).toBe('pal_env_2');
    }, COLD_BUILD_TIMEOUT);

    it('T2.2 paletteId resync updates .mosetta/publish.json locally, stays read-only in CI=true and file-free mode, and never touches package.json or legacy manifest', async () => {
      const host = await startMockHostServer({ remotePaletteId: 'pal_new999' });
      const token = makeProgramJwt({ issuer: host.origin });
      const cfgDir = tracker.makeTempDir('pnp-f8-resync-cfg-');

      // Case A: local .mosetta/publish.json (CI unset) -> updates targets.default.paletteId
      const dirA = tracker.makeTempDir('pnp-f8-resync-a-');
      createPalettePackage(dirA, {
        name: '@acme/resync',
        version: '0.1.0',
        exports: { './card': './tiles/card/card.component.tsx' },
        mosetta: { title: 'Resync A' },
        fileMap: {
          'tiles/card/card.component.tsx': componentSource('ResyncA'),
          '.mosetta/publish.json': JSON.stringify({
            targets: {
              default: {
                cabinet: host.origin,
                api: host.origin,
                authOrigins: [host.origin],
                target: 'palettes/@acme/resync',
                project: 'resync',
                paletteId: 'pal_old111',
              },
            },
          }, null, 2),
        },
      });
      buildDistFixtures(dirA, '@acme/resync', '0.1.0', 'card');
      const pkgBeforeA = fs.readFileSync(path.join(dirA, 'package.json'), 'utf8');

      const resA = await runMosettaCli(
        ['push', '--root', dirA, '--no-build', '--json'],
        {
          cwd: dirA,
          env: isolatedCliEnv({ MOSETTA_CONFIG_DIR: cfgDir, MOSETTA_TOKEN: token, MOSETTA_AUTH_ORIGINS: host.origin }),
        },
      );
      expect(resA.status, resA.stderr || resA.stdout).toBe(0);
      expect(readJson(path.join(dirA, '.mosetta', 'publish.json')).targets.default.paletteId).toBe('pal_new999');
      expect(fs.readFileSync(path.join(dirA, 'package.json'), 'utf8')).toBe(pkgBeforeA);
      expect(fs.existsSync(path.join(dirA, LEGACY_MANIFEST_NAME))).toBe(false);

      // Case B: .mosetta/publish.json with CI=true -> stays read-only
      const dirB = tracker.makeTempDir('pnp-f8-resync-b-');
      createPalettePackage(dirB, {
        name: '@acme/resync',
        version: '0.1.0',
        exports: { './card': './tiles/card/card.component.tsx' },
        mosetta: { title: 'Resync B' },
        fileMap: {
          'tiles/card/card.component.tsx': componentSource('ResyncB'),
          '.mosetta/publish.json': JSON.stringify({
            targets: {
              default: {
                cabinet: host.origin,
                api: host.origin,
                authOrigins: [host.origin],
                target: 'palettes/@acme/resync',
                project: 'resync',
                paletteId: 'pal_old111',
              },
            },
          }, null, 2),
        },
      });
      buildDistFixtures(dirB, '@acme/resync', '0.1.0', 'card');

      const resB = await runMosettaCli(
        ['push', '--root', dirB, '--no-build'],
        {
          cwd: dirB,
          env: isolatedCliEnv({
            CI: 'true',
            MOSETTA_CONFIG_DIR: cfgDir,
            MOSETTA_TOKEN: token,
            MOSETTA_AUTH_ORIGINS: host.origin,
          }),
        },
      );
      expect(resB.status, resB.stderr || resB.stdout).toBe(0);
      expect(readJson(path.join(dirB, '.mosetta', 'publish.json')).targets.default.paletteId).toBe('pal_old111');
      expect(resB.stdout + resB.stderr).toMatch(/pal_new999/);

      // Case C: file-free mode -> .mosetta/publish.json NOT created
      const dirC = tracker.makeTempDir('pnp-f8-resync-c-');
      createPalettePackage(dirC, {
        name: '@acme/resync',
        version: '0.1.0',
        exports: { './card': './tiles/card/card.component.tsx' },
        mosetta: { title: 'Resync C' },
        fileMap: { 'tiles/card/card.component.tsx': componentSource('ResyncC') },
      });
      buildDistFixtures(dirC, '@acme/resync', '0.1.0', 'card');
      const pkgBeforeC = fs.readFileSync(path.join(dirC, 'package.json'), 'utf8');

      const resC = await runMosettaCli(
        ['push', '--root', dirC, '--no-build', '--json'],
        {
          cwd: dirC,
          env: isolatedCliEnv({
            MOSETTA_CONFIG_DIR: cfgDir,
            MOSETTA_CABINET: host.origin,
            MOSETTA_API: host.origin,
            MOSETTA_TARGET: 'palettes/@acme/resync',
            MOSETTA_PROJECT: 'resync',
            MOSETTA_PALETTE_ID: 'pal_old111',
            MOSETTA_TOKEN: token,
            MOSETTA_AUTH_ORIGINS: host.origin,
          }),
        },
      );
      expect(resC.status, resC.stderr || resC.stdout).toBe(0);
      expect(fs.existsSync(path.join(dirC, '.mosetta', 'publish.json'))).toBe(false);
      expect(fs.readFileSync(path.join(dirC, 'package.json'), 'utf8')).toBe(pkgBeforeC);
    });

    it('T2.3 mosetta push --check conflict refusal and fail-closed config/auth/destination-pinning errors', async () => {
      const cfgDir = tracker.makeTempDir('pnp-f8-err-cfg-');
      const conflictHost = await startMockHostServer({
        conflicts: [{ id: '@acme/err@1.0.0/card/component', release: '@acme/err@1.0.0' }],
      });
      const token = makeProgramJwt({ issuer: conflictHost.origin });

      // (a) --check conflict refusal
      const dirA = tracker.makeTempDir('pnp-f8-err-a-');
      createPalettePackage(dirA, {
        name: '@acme/err',
        version: '1.0.0',
        exports: { './card': './tiles/card/card.component.tsx' },
        mosetta: { title: 'Err Palette' },
        fileMap: { 'tiles/card/card.component.tsx': componentSource('ErrCard') },
      });
      buildDistFixtures(dirA, '@acme/err', '1.0.0', 'card');

      const resA = await runMosettaCli(
        ['push', '--root', dirA, '--no-build', '--check'],
        {
          cwd: dirA,
          env: isolatedCliEnv({
            MOSETTA_CONFIG_DIR: cfgDir,
            MOSETTA_CABINET: conflictHost.origin,
            MOSETTA_API: conflictHost.origin,
            MOSETTA_TARGET: 'palettes/@acme/err',
            MOSETTA_TOKEN: token,
            MOSETTA_AUTH_ORIGINS: conflictHost.origin,
          }),
        },
      );
      expect(resA.status).not.toBe(0);
      expect(resA.stdout + resA.stderr).toContain('mosetta version patch');
      expect(conflictHost.requests.some((r) => r.action === 'push')).toBe(false);

      // (b) no .mosetta/publish.json and no target flags/env
      const resB = await runMosettaCli(
        ['push', '--root', dirA, '--no-build'],
        { cwd: dirA, env: isolatedCliEnv({ MOSETTA_CONFIG_DIR: cfgDir, MOSETTA_TOKEN: token }) },
      );
      expect(resB.status).not.toBe(0);
      expect(resB.stdout + resB.stderr).toMatch(/target|link|publish/i);

      // (c) missing MOSETTA_TOKEN + empty MOSETTA_CONFIG_DIR
      const resC = await runMosettaCli(
        ['push', '--root', dirA, '--no-build'],
        {
          cwd: dirA,
          env: isolatedCliEnv({
            MOSETTA_CONFIG_DIR: cfgDir,
            MOSETTA_CABINET: conflictHost.origin,
            MOSETTA_API: conflictHost.origin,
            MOSETTA_TARGET: 'palettes/@acme/err',
          }),
        },
      );
      expect(resC.status).not.toBe(0);
      expect(resC.stdout + resC.stderr).toContain('mosetta login');

      // (d) split cabinet + api where apiOrigin is NOT pinned in MOSETTA_AUTH_ORIGINS
      const cabinetHost = await startMockHostServer();
      const apiHost = await startMockHostServer();
      const splitToken = makeProgramJwt({ issuer: cabinetHost.origin });
      const resD = await runMosettaCli(
        ['push', '--root', dirA, '--no-build'],
        {
          cwd: dirA,
          env: isolatedCliEnv({
            MOSETTA_CONFIG_DIR: cfgDir,
            MOSETTA_CABINET: cabinetHost.origin,
            MOSETTA_API: apiHost.origin,
            MOSETTA_TARGET: 'palettes/@acme/err',
            MOSETTA_TOKEN: splitToken,
            MOSETTA_AUTH_ORIGINS: cabinetHost.origin,
          }),
        },
      );
      expect(resD.status).not.toBe(0);
      expect(resD.stdout + resD.stderr).toMatch(/pinned|MOSETTA_AUTH_ORIGINS/i);
      const apiAuthRequests = apiHost.requests.filter((r) => typeof r.headers.authorization === 'string');
      expect(apiAuthRequests).toHaveLength(0);
    });

    it('T2.4 Rejects invalid input boundaries (insecure cabinet origin, malformed .mosetta/publish.json, --draft on non-palette target, invalid deploy --target)', async () => {
      const cfgDir = tracker.makeTempDir('pnp-f8-invalid-cfg-');
      const rootDir = tracker.makeTempDir('pnp-f8-invalid-');
      const host = await startMockHostServer();
      const token = makeProgramJwt({ issuer: host.origin });

      createPalettePackage(rootDir, {
        name: '@acme/invalid-inputs',
        version: '0.1.0',
        exports: { './card': './tiles/card/card.component.tsx' },
        mosetta: { title: 'Invalid Inputs' },
        fileMap: { 'tiles/card/card.component.tsx': componentSource('InvalidCard') },
      });
      buildDistFixtures(rootDir, '@acme/invalid-inputs', '0.1.0', 'card');

      // (a) non-HTTPS non-loopback origin
      const badOrigin = await runMosettaCli(
        ['login', '--root', rootDir, '--cabinet', 'http://insecure.example.com', '--no-browser'],
        { cwd: rootDir, env: isolatedCliEnv({ MOSETTA_CONFIG_DIR: cfgDir }) },
      );
      expect(badOrigin.status).not.toBe(0);

      // (b) malformed .mosetta/publish.json
      writeFiles(rootDir, { '.mosetta/publish.json': '{not-valid-json' });
      const badJson = await runMosettaCli(
        ['push', '--root', rootDir, '--no-build'],
        { cwd: rootDir, env: isolatedCliEnv({ MOSETTA_CONFIG_DIR: cfgDir, MOSETTA_TOKEN: token }) },
      );
      expect(badJson.status).not.toBe(0);

      // (c) --draft on non-palette target-path
      fs.rmSync(path.join(rootDir, '.mosetta', 'publish.json'), { force: true });
      const badDraftTarget = await runMosettaCli(
        [
          'push',
          '--root',
          rootDir,
          '--no-build',
          '--draft',
          '--cabinet',
          host.origin,
          '--api',
          host.origin,
          '--target-path',
          'platform',
          '--auth-origin',
          host.origin,
        ],
        { cwd: rootDir, env: isolatedCliEnv({ MOSETTA_CONFIG_DIR: cfgDir, MOSETTA_TOKEN: token }) },
      );
      expect(badDraftTarget.status).not.toBe(0);
      expect(host.requests.some((r) => r.action === 'draft')).toBe(false);

      // (d) invalid deploy --target
      const badDeployTarget = await runMosettaCli(
        ['deploy', '--root', rootDir, '--target', 'bad/name'],
        { cwd: rootDir, env: isolatedCliEnv({ MOSETTA_CONFIG_DIR: cfgDir }) },
      );
      expect(badDeployTarget.status).not.toBe(0);
    });

    it('T2.5 mosetta deploy uploads canonical <pkg>@<ver>/<tile>/<tileBase>.<facet>.js and deps/ to startS3Fake and refuses overwriting a deployed version', async () => {
      const s3 = await startS3Fake({ publicBuckets: ['code'] });
      closers.push(() => s3.close());

      const rootDir = tracker.makeTempDir('pnp-f8-deploy-');
      const credentials = { accessKeyId: 'test-key', secretAccessKey: 'test-secret-0123456789abcdef' };
      const s3Of = (bucket) => ({ transport: 's3', endpoint: `${s3.origin}/`, bucket, credentials });
      const providers = [
        { name: 'cdn', store: 'public-code', intent: 'read', connector: { transport: 'web', url: `${s3.origin}/code/` } },
        { name: 'cdn-upload', store: 'public-code', intent: 'read-write', connector: s3Of('code') },
        { name: 'private', store: 'private-code', intent: 'read-write', connector: s3Of('private') },
        { name: 'content', store: 'content', intent: 'read-write', connector: s3Of('site') },
      ];

      createPalettePackage(rootDir, {
        name: '@acme/s3-site',
        version: '0.1.0',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: {
          './main': './tiles/main/main.component.tsx',
          './api': './tiles/api/api.server.ts',
        },
        mosetta: { title: 'S3 Deploy Site' },
        fileMap: {
          'tiles/main/main.component.tsx': componentSource('DeployMainV1', { cssImport: './main.styles.css' }),
          'tiles/main/main.styles.css': stylesSource('.deploy-main', 'rgb(1, 2, 3)'),
          'tiles/api/api.server.ts': serverSource('deployPing'),
          '.mosetta/providers.stage.json': JSON.stringify(providers, null, 2),
        },
      });

      const buildRes = await runMosettaCli(
        ['build', '--root', rootDir, '--no-typecheck', '--standalone'],
        { cwd: rootDir, env: isolatedCliEnv() },
      );
      expect(buildRes.status, buildRes.stderr || buildRes.stdout).toBe(0);

      // 1) --dry-run leaves S3 buckets empty
      const dryRun = await runMosettaCli(
        ['deploy', '--root', rootDir, '--target', 'stage', '--dry-run'],
        { cwd: rootDir, env: isolatedCliEnv() },
      );
      expect(dryRun.status, dryRun.stderr || dryRun.stdout).toBe(0);
      expect(s3.keys('code')).toEqual([]);

      // 2) actual deploy uploads canonical artifacts
      const deployed = await runMosettaCli(
        ['deploy', '--root', rootDir, '--target', 'stage'],
        { cwd: rootDir, env: isolatedCliEnv() },
      );
      expect(deployed.status, deployed.stderr || deployed.stdout).toBe(0);

      const codeKeys = s3.keys('code');
      const privKeys = s3.keys('private');
      expect(codeKeys).toContain('@acme/s3-site@0.1.0/main/main.component.js');
      expect(codeKeys.some((k) => k.startsWith('deps/react@'))).toBe(true);
      expect(codeKeys).toContain('index.json');
      expect(codeKeys).toContain('@acme/s3-site@0.1.0/manifest.json');
      expect(privKeys).toContain('index.json');
      expect(privKeys).toContain('@acme/s3-site@0.1.0/manifest.json');
      expect(privKeys).toContain('@acme/s3-site@0.1.0/api/api.server.mjs');
      expect(codeKeys.some((k) => LEGACY_NS_RE.test(k) || k.startsWith(`${LEGACY_MODULES_DIR}/`))).toBe(false);

      // 3) edit source, rebuild under same 0.1.0, and confirm deploy refuses overwrite
      writeFiles(rootDir, {
        'tiles/main/main.component.tsx': componentSource('DeployMainMutated', { cssImport: './main.styles.css' }),
      });
      const rebuildRes = await runMosettaCli(
        ['build', '--root', rootDir, '--no-typecheck', '--standalone'],
        { cwd: rootDir, env: isolatedCliEnv() },
      );
      expect(rebuildRes.status, rebuildRes.stderr || rebuildRes.stdout).toBe(0);

      const refused = await runMosettaCli(
        ['deploy', '--root', rootDir, '--target', 'stage'],
        { cwd: rootDir, env: isolatedCliEnv() },
      );
      expect(refused.status).not.toBe(0);
    }, COLD_BUILD_TIMEOUT);

    it('T2.6 mosetta doctor diagnoses missing .gitignore entry for .mosetta/, forbidden legacy fields in package.json, and unreachable host without --offline', async () => {
      const cfgDir = tracker.makeTempDir('pnp-f8-docdiag-cfg-');
      const closedPort = await freePort();
      const closedOrigin = `http://127.0.0.1:${closedPort}`;
      const goodOrigin = 'https://platform.example.test';
      const token = makeProgramJwt({ issuer: goodOrigin });

      // (a) .git/ + .gitignore missing .mosetta/
      const dirA = tracker.makeTempDir('pnp-f8-docdiag-a-');
      createPalettePackage(dirA, {
        name: '@acme/diag-gitignore',
        version: '0.1.0',
        exports: { './card': './tiles/card/card.component.tsx' },
        mosetta: { title: 'Diag Gitignore' },
        fileMap: {
          '.git/HEAD': 'ref: refs/heads/main\n',
          '.gitignore': 'node_modules/\n',
          'tiles/card/card.component.tsx': componentSource('DiagCard'),
          '.mosetta/publish.json': JSON.stringify({
            targets: { default: { cabinet: goodOrigin, api: goodOrigin, authOrigins: [goodOrigin], target: 'palettes/@acme/diag-gitignore' } },
          }),
        },
      });
      buildDistFixtures(dirA, '@acme/diag-gitignore', '0.1.0', 'card');

      const resA = await runMosettaCli(
        ['doctor', '--root', dirA, '--offline', '--json'],
        { cwd: dirA, env: isolatedCliEnv({ MOSETTA_CONFIG_DIR: cfgDir, MOSETTA_TOKEN: token, MOSETTA_AUTH_ORIGINS: goodOrigin }) },
      );
      const reportA = lastJsonLine(resA.stdout);
      expect(JSON.stringify(reportA.checks)).toContain('.mosetta');
      expect(reportA.checks.some((c) => c.status !== 'pass' && `${c.id} ${c.message}`.includes('.mosetta'))).toBe(true);

      // (b) forbidden legacy fields in package.json#mosetta
      const dirB = tracker.makeTempDir('pnp-f8-docdiag-b-');
      createPalettePackage(dirB, {
        name: '@acme/diag-forbidden',
        version: '0.1.0',
        exports: { './card': './tiles/card/card.component.tsx' },
        mosetta: { title: 'Diag Forbidden', brand: 'legacy', publish: {} },
        fileMap: {
          '.gitignore': '.mosetta/\n',
          'tiles/card/card.component.tsx': componentSource('DiagCardB'),
        },
      });
      buildDistFixtures(dirB, '@acme/diag-forbidden', '0.1.0', 'card');

      const resB = await runMosettaCli(
        ['doctor', '--root', dirB, '--offline', '--json'],
        { cwd: dirB, env: isolatedCliEnv({ MOSETTA_CONFIG_DIR: cfgDir, MOSETTA_TOKEN: token, MOSETTA_AUTH_ORIGINS: goodOrigin }) },
      );
      expect(resB.status).not.toBe(0);
      const reportB = lastJsonLine(resB.stdout);
      expect(reportB.ok).toBe(false);
      expect(reportB.checks.some((c) => c.status === 'fail')).toBe(true);

      // (c) unreachable host without --offline
      const dirC = tracker.makeTempDir('pnp-f8-docdiag-c-');
      createPalettePackage(dirC, {
        name: '@acme/diag-net',
        version: '0.1.0',
        exports: { './card': './tiles/card/card.component.tsx' },
        mosetta: { title: 'Diag Net' },
        fileMap: {
          '.gitignore': '.mosetta/\n',
          'tiles/card/card.component.tsx': componentSource('DiagCardC'),
          '.mosetta/publish.json': JSON.stringify({
            targets: { default: { cabinet: closedOrigin, api: closedOrigin, authOrigins: [closedOrigin], target: 'palettes/@acme/diag-net' } },
          }),
        },
      });
      buildDistFixtures(dirC, '@acme/diag-net', '0.1.0', 'card');

      const resC = await runMosettaCli(
        ['doctor', '--root', dirC, '--json'],
        { cwd: dirC, env: isolatedCliEnv({ MOSETTA_CONFIG_DIR: cfgDir }) },
      );
      expect(resC.status).not.toBe(0);
      const reportC = lastJsonLine(resC.stdout);
      expect(reportC.ok).toBe(false);
      expect(reportC.checks.some((c) => c.id === 'connectivity' && c.status === 'fail')).toBe(true);
    });

    it('T2.7 mosetta version patch --package <scoped|unscoped> bumps a linked kit package.json#version without legacy manifest', async () => {
      const appDir = tracker.makeTempDir('pnp-f8-version-');
      createPalettePackage(appDir, {
        name: '@acme/app',
        version: '0.1.0',
        dependencies: { '@acme/ui-kit': '0.2.5', 'ui-kit': '0.3.1' },
        exports: { './home': './tiles/home/home.component.tsx' },
        mosetta: { title: 'App' },
        fileMap: {
          'tiles/home/home.component.tsx': componentSource('Home'),
          'node_modules/@acme/ui-kit/package.json': JSON.stringify({
            name: '@acme/ui-kit',
            version: '0.2.5',
            type: 'module',
            exports: { '.': './index.js' },
          }, null, 2),
          'node_modules/@acme/ui-kit/index.js': 'export const uiKit = true;\n',
          'node_modules/ui-kit/package.json': JSON.stringify({
            name: 'ui-kit',
            version: '0.3.1',
            type: 'module',
            exports: { '.': './index.js' },
          }, null, 2),
          'node_modules/ui-kit/index.js': 'export const unscopedUiKit = true;\n',
        },
      });

      const okScoped = await runMosettaCli(
        ['version', 'patch', '--root', appDir, '--package', '@acme/ui-kit'],
        { cwd: appDir, env: isolatedCliEnv() },
      );
      expect(okScoped.status, okScoped.stderr || okScoped.stdout).toBe(0);
      expect(readJson(path.join(appDir, 'node_modules', '@acme', 'ui-kit', 'package.json')).version).toBe('0.2.6');

      const okUnscoped = await runMosettaCli(
        ['version', 'patch', '--root', appDir, '--package', 'ui-kit'],
        { cwd: appDir, env: isolatedCliEnv() },
      );
      expect(okUnscoped.status, okUnscoped.stderr || okUnscoped.stdout).toBe(0);
      expect(readJson(path.join(appDir, 'node_modules', 'ui-kit', 'package.json')).version).toBe('0.3.2');
      expect(readJson(path.join(appDir, 'package.json')).version).toBe('0.1.0');
      expect(fs.existsSync(path.join(appDir, LEGACY_MANIFEST_NAME))).toBe(false);

      const missingRes = await runMosettaCli(
        ['version', 'patch', '--root', appDir, '--package', '@acme/missing'],
        { cwd: appDir, env: isolatedCliEnv() },
      );
      expect(missingRes.status).not.toBe(0);
    });

    it('T2.8 mosetta build resolves released IDs from .mosetta/publish.json for scoped @scope/pkg and emits prefabs/<pkg>/<name>.json', async () => {
      const rootDir = tracker.makeTempDir('pnp-f8-autoreleased-');
      const outDir = tracker.makeTempDir('pnp-f8-autoreleased-out-');
      const cfgDir = tracker.makeTempDir('pnp-f8-autoreleased-cfg-');
      const host = await startMockHostServer({
        releasedIds: ['@acme/rel-app@1.0.0/__palette__/distribution'],
      });
      const token = makeProgramJwt({ issuer: host.origin });

      createPalettePackage(rootDir, {
        name: '@acme/rel-app',
        version: '1.0.0',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: { './hero': './tiles/hero/hero.component.tsx' },
        mosetta: { title: 'Released Lookup App' },
        fileMap: {
          'tiles/hero/hero.component.tsx': componentSource('ReleasedHero'),
          'prefabs/heroCard/prefab.json': JSON.stringify({ live: 1, type: 'unit' }, null, 2),
          'prefabs/heroCard/versions/1.json': JSON.stringify({
            root: {
              reference: '@acme/rel-app@1.0.0/hero',
              settings: {},
              children: [],
            },
          }, null, 2),
          '.mosetta/publish.json': JSON.stringify({
            targets: {
              stage: {
                cabinet: host.origin,
                api: host.origin,
                authOrigins: [host.origin],
                target: 'palettes/@acme/rel-app',
                project: 'rel-app',
              },
            },
          }, null, 2),
        },
      });

      const res = await runMosettaCli(
        ['build', '--root', rootDir, '--target', 'stage', '--out', outDir, '--no-typecheck'],
        {
          cwd: rootDir,
          env: isolatedCliEnv({
            MOSETTA_CONFIG_DIR: cfgDir,
            MOSETTA_TOKEN: token,
            MOSETTA_AUTH_ORIGINS: host.origin,
          }),
        },
      );
      expect(res.status, res.stderr || res.stdout).toBe(0);

      const releasedReq = host.requests.find((r) => r.method === 'GET' && r.pathname.endsWith('/released'));
      expect(releasedReq).toBeTruthy();
      expect(releasedReq?.decodedPkg).toBe('@acme/rel-app');
      expect(releasedReq?.headers.authorization).toBe(`Bearer ${token}`);
      expect(fs.existsSync(path.join(outDir, 'public', 'prefabs', '@acme', 'rel-app', 'heroCard.json'))).toBe(true);
    }, COLD_BUILD_TIMEOUT);
  });
});
