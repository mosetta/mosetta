import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import esbuild from 'esbuild';
import { JSDOM } from 'jsdom';
import * as ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import * as coreNaming from '@mosetta/core/naming';
import { DocIndex, tileDocHref } from '@mosetta/build/docs';
import { DefaultRootComponent, NODE_ID_ATTRIBUTE, tileScopeClass } from '@mosetta/react';
import * as runtimeNaming from '@mosetta/runtime/naming';
import { parseTar } from '@mosetta/tar';
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import { freePort } from './harness/freePort.mjs';
import { startS3Fake } from './harness/s3Fake.mjs';
import {
  HOST_URL_RE,
  LEGACY_DOCS_SITE,
  LEGACY_MANIFEST_NAME,
  LEGACY_MODULES_DIR,
  LEGACY_NS_MARKER,
  LEGACY_NS_RE,
  MOSETTA_BIN,
  MOSETTA_ROOT,
  buildPaletteViaCli,
  componentSource,
  createMinimalFrameworkStubs,
  createPalettePackage,
  createTempTracker,
  editorSource,
  importBuildApi,
  listFilesRecursive,
  readJson,
  readPrivateModulesManifest,
  readPublicModulesManifest,
  runCreateMosettaCli,
  runMosettaCli,
  runNodeBin,
  scriptSource,
  serverSource,
  settingsSource,
  stylesSource,
  writeFiles,
  writePnpmLockfile,
} from './helpers/packageNativePalettesHarness.mjs';
import { readThreeTierCatalogFromMemFs } from './helpers/threeTierFixture.mjs';

const require = createRequire(import.meta.url);
const LEGACY_MANIFEST_RE = new RegExp(LEGACY_MANIFEST_NAME.replace('.', '\\.'));
const LEGACY_DOCS_SITE_RE = new RegExp(LEGACY_DOCS_SITE.replace('/', '\\/'));
const CANONICAL_REF_RE = /^(?:@[a-z0-9][a-z0-9-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,63}@(?:live|\d+\.\d+\.\d+)\/[a-zA-Z0-9/_-]+$/;
const FORBIDDEN_PALETTE_KEYS = ['brand', 'libraries', 'devLibraries', 'publish'];

const R_DIR = fs.realpathSync(path.join(MOSETTA_ROOT, 'packages', 'integration-tests', 'node_modules'));
const REACT_ALIAS = {
  'react/jsx-runtime': path.join(R_DIR, 'react', 'jsx-runtime.js'),
  'react-dom/client': path.join(R_DIR, 'react-dom', 'client.js'),
  'react-dom': path.join(R_DIR, 'react-dom'),
  react: path.join(R_DIR, 'react'),
  scheduler: path.join(R_DIR, 'scheduler'),
};

const tracker = createTempTracker();
const closers = [];

afterEach(async () => {
  while (closers.length > 0) {
    const close = closers.pop();
    if (close) await close();
  }
  tracker.cleanup();
});

// Lazy import wrappers for pre-M2/M3/M4/M5 modules so vitest discovery succeeds prior to M6.
async function importRuntimeLoader() {
  return import('@mosetta/runtime/loader');
}

async function importRuntimeResolver() {
  return import('@mosetta/runtime/resolver');
}

async function importRuntimeBootstrap() {
  return import('@mosetta/runtime/bootstrap');
}

async function importRuntimeClient() {
  return import('@mosetta/runtime/client');
}

async function importServerClosureLinker() {
  return import('../../server/src/ssr/closureLinker.ts');
}

async function importServerVersionAlignment() {
  return import('../../server/src/versionAlignment.ts');
}

async function importServerPreviewOverride() {
  return import('@mosetta/server/previewOverride');
}

async function importServerRender() {
  return import('@mosetta/server/render');
}

async function importServerSiteComposition() {
  return import('../../server/src/siteComposition.ts');
}

async function importServerBoundaryHeaders() {
  return import('../../server/src/factory/boundaryHeaders.ts');
}

async function importServerSecrets() {
  return import('@mosetta/server/secrets');
}

async function importServerActionCore() {
  return import('@mosetta/server-action/core');
}

async function importContentPermissionCatalogue() {
  return import('../../content/src/permissionCatalogue.ts');
}

async function importContentUnits() {
  return import('@mosetta/content/units');
}

async function importContentPageEdits() {
  return import('@mosetta/content/pageEdits');
}

async function importIdentityPolicy() {
  return import('../../identity/src/authorization/policy.ts');
}

async function importSettingsCheck() {
  return import('../../settings/src/check.ts');
}

async function importTenancy() {
  return import('../../tenancy/src/tenancy.ts');
}

async function importHostApi() {
  return import('../../host-platform/src/platform/apiHost.ts');
}

async function importServicesCodec() {
  return import('../../services/src/protocolCodec.ts');
}

async function importServicesInvocation() {
  return import('../../services/src/publisherServiceInvocation.ts');
}

async function importMcp() {
  return import('../../mcp/src/mcp.ts');
}

async function importTelemetrySchema() {
  return import('../../telemetry/src/schemaCatalog.ts');
}

async function importVpsLoopback() {
  return import('../../vps/src/vpsInternalLoopback.ts');
}

async function importCliDev() {
  return import('../../cli/src/dev.mjs');
}

async function importCliEvaluate() {
  return import('../../cli/src/evaluate.mjs');
}

async function importScaffold() {
  return import('../../scaffold/src/scaffold.ts');
}

async function importBrowserForge() {
  return import('../../browser-forge/src/browser-forge.ts');
}

async function importToolsDocsGather() {
  return import('../../../tools/docs/gather.mjs');
}

async function importBuildBinding() {
  return import('./harness/buildBinding.mjs');
}

async function buildInMemory(rootDir, {
  mode = 'production',
  cache = null,
  released = null,
  evaluate = null,
} = {}) {
  const api = await importBuildApi();
  const fileSystem = new api.NodeFileSystem();
  const frameworkDir = api.frameworkDirOf(fileSystem);
  const catalog = api.scanCatalog({
    fileSystem,
    root: rootDir,
    frameworkDir,
    includeDev: mode !== 'production',
    log: () => {},
  });
  const resolver = new api.PackagesResolver({
    fileSystem,
    catalog: { ...catalog, framework: api.frameworkResolutions() },
  });
  const state = await api.build(rootDir, {
    mode,
    log: () => {},
    fileSystem,
    resolver,
    engine: api.engine,
    frameworkDir,
    buildConfig: api.INERT_BUILD_CONFIG,
    ...(cache ? { cache } : {}),
    ...(released ? { released } : {}),
    ...(evaluate ? { evaluate } : {}),
  });
  return { api, state };
}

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

function makeTestSealerKeyB64() {
  return Buffer.alloc(32, 9).toString('base64');
}

function lastJsonLine(stdout) {
  const lines = String(stdout ?? '').trim().split(/\r?\n/).reverse();
  const candidate = lines.find((line) => line.trim().startsWith('{')) ?? stdout;
  return JSON.parse(candidate);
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

function swapGlobals(dom) {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevLocation = globalThis.location;
  const prevLoader = globalThis.__mosettaLoader__;
  const prevPageBoot = globalThis.__mosettaPageBoot__;
  const prevStarted = globalThis.__mosettaStarted__;
  const prevModules = globalThis.__mosettaModules__;
  const prevRegistry = globalThis.__mosetta__;

  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  delete globalThis.__mosettaLoader__;
  delete globalThis.__mosettaPageBoot__;
  delete globalThis.__mosettaStarted__;
  delete globalThis.__mosettaModules__;
  globalThis.__mosetta__ = {};

  return () => {
    dom.window.close();
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.location = prevLocation;
    if (prevLoader === undefined) delete globalThis.__mosettaLoader__;
    else globalThis.__mosettaLoader__ = prevLoader;
    if (prevPageBoot === undefined) delete globalThis.__mosettaPageBoot__;
    else globalThis.__mosettaPageBoot__ = prevPageBoot;
    if (prevStarted === undefined) delete globalThis.__mosettaStarted__;
    else globalThis.__mosettaStarted__ = prevStarted;
    if (prevModules === undefined) delete globalThis.__mosettaModules__;
    else globalThis.__mosettaModules__ = prevModules;
    if (prevRegistry === undefined) delete globalThis.__mosetta__;
    else globalThis.__mosetta__ = prevRegistry;
  };
}

function makeMockSourceStore(entries = new Map()) {
  let seq = 0;
  return {
    get: async (key) => {
      const entry = entries.get(key);
      if (!entry) return new Response('Not Found', { status: 404 });
      return new Response(entry.body, {
        status: 200,
        headers: { 'content-type': entry.contentType, etag: entry.etag },
      });
    },
    put: async (key, body, meta) => {
      const existing = entries.get(key);
      if (meta?.ifNoneMatch === '*' && existing) return new Response(null, { status: 412 });
      if (meta?.ifMatch && (!existing || existing.etag !== meta.ifMatch)) return new Response(null, { status: 412 });
      seq += 1;
      const etag = `"etag-${seq}"`;
      entries.set(key, { body, contentType: meta?.contentType ?? 'application/octet-stream', etag });
      return new Response(null, { status: 200, headers: { etag } });
    },
    finish: async () => {},
    abandon: async () => {},
  };
}

async function startRealApiHostServer({
  subdomain = 'shop-site',
  defaultBrand = '@acme/shop',
  releasedIds = [],
  nextVersion = '1.0.1',
} = {}) {
  const { apiPaletteProject, serveApi } = await importHostApi();
  const { MemoryRegistry } = await importTenancy();

  const registry = new MemoryRegistry({
    people: [{ id: 'u_1', via: 'github', login: 'alice', email: 'alice@example.test' }],
  });
  const created = await registry.create({
    subdomain,
    owner: { id: 'u_1', via: 'github', login: 'alice' },
    status: 'active',
    newcomerLimit: 5,
  });
  if (!created.ok) throw new Error(`Failed to create project: ${created.code}`);

  const requests = [];
  const sourceStores = new Map();
  let origin = '';

  const host = {
    identity: {
      person: async () => ({ id: 'u_1', via: 'github', login: 'alice', email: 'alice@example.test' }),
      caller: async (projectId) => ({
        proof: {
          kind: 'user',
          personId: 'u_1',
          sessionId: 's_1',
          tokenId: 't_1',
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
          via: ['bearer'],
        },
        person: { id: 'u_1', via: 'github', login: 'alice' },
        current: {
          kind: 'user',
          personId: 'u_1',
          sessionId: 's_1',
          tokenId: 't_1',
          projectId,
          scopeIds: ['*'],
          cacheable: true,
          expiresAtMs: Date.now() + 3600_000,
          may: [
            { projectId, permission: 'code.edit', scopeId: '*' },
            { projectId, permission: 'code.release', scopeId: '*' },
          ],
        },
      }),
    },
    registry,
    cabinetProjectId: null,
    targets: new Map(),
    fullIdOf: async (mod) => (mod === 'code' ? '@mosetta/api@0.0.1/code/server' : null),
    captureTarget: async () => {},
    run: async (request, code) => {
      const bodyBuf = Buffer.from(await request.arrayBuffer());
      const action = code?.action ?? null;
      const pkg = code?.target?.palette ?? defaultBrand;
      if (action === 'plan') {
        const jsonBody = bodyBuf.byteLength > 0 ? JSON.parse(bodyBuf.toString('utf8')) : {};
        const fresh = (jsonBody.files?.public ?? []).map((f) => f.key);
        return new Response(JSON.stringify({
          ok: true,
          fresh,
          same: 0,
          rebuilt: 0,
          kept: 0,
          conflicts: [],
          need: { public: fresh, private: (jsonBody.files?.private ?? []).map((f) => f.key) },
          palette: pkg,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      let tarEntries = {};
      let releaseManifest = {};
      if (bodyBuf.byteLength > 0 && request.headers.get('content-type')?.includes('application/json') !== true) {
        tarEntries = parseTarEntries(bodyBuf);
        if (tarEntries['release.json']) {
          releaseManifest = JSON.parse(tarEntries['release.json'].toString('utf8'));
        }
      } else if (bodyBuf.byteLength > 0) {
        releaseManifest = JSON.parse(bodyBuf.toString('utf8'));
      }
      if (action === 'draft') {
        const channel = releaseManifest.provenance?.channel ?? releaseManifest.channel ?? 'pr-1';
        const draftId = `${channel}-v1`;
        const version = releaseManifest.files?.public?.[0]?.key?.match(/@(\d+\.\d+\.\d+)\//)?.[1] ?? nextVersion;
        return new Response(JSON.stringify({
          ok: true,
          draft: { id: draftId, channel, revision: 1, version, blocks: [] },
          look: `${origin}/?previewOverride=${encodeURIComponent(`${pkg}:${draftId}`)}`,
          palette: pkg,
          tarKeys: Object.keys(tarEntries),
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (action === 'push') {
        return new Response(JSON.stringify({
          ok: true,
          release: {
            id: 'rel-real-1',
            fresh: (releaseManifest.files?.public ?? []).map((f) => f.key),
            uploaded: {
              public: Object.keys(tarEntries).filter((k) => k.startsWith('public/')).length,
              private: Object.keys(tarEntries).filter((k) => k.startsWith('private/')).length,
            },
          },
          palette: pkg,
          tarKeys: Object.keys(tarEntries),
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        ok: true,
        released: releasedIds,
        nextVersion,
        brand: pkg,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    build: async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }),
    paletteTarget: async (brand, requestedProject) => {
      const hint = requestedProject ?? created.project.namespace;
      const resolved = await apiPaletteProject(registry, brand, hint);
      if (!resolved) return null;
      return {
        name: `palettes/${brand}`,
        palette: brand,
        project: resolved.namespace,
        providers: [],
        requireClean: false,
      };
    },
    ensurePalette: async (brand, _permission, options) => {
      const hint = options?.project ?? created.project.namespace;
      const proj = (await registry.byNamespace(hint)) ?? (await registry.bySubdomain(hint));
      if (!proj) return { ok: false, code: 'PROJECT_NOT_FOUND', message: `project "${hint}" not found` };
      const res = await registry.ensurePalette(proj.id, brand, options?.paletteId);
      if (!res.ok) return { ok: false, code: res.code, message: res.message };
      return { ok: true, paletteId: res.palette.id, synced: res.synced };
    },
    sourcesOf: async (target) => {
      let entries = sourceStores.get(target.name);
      if (!entries) {
        entries = new Map();
        sourceStores.set(target.name, entries);
      }
      return makeMockSourceStore(entries);
    },
    releasedOf: async () => releasedIds,
    lookLink: async (brand, override) => `${origin}/?previewOverride=${encodeURIComponent(override)}&palette=${encodeURIComponent(brand)}`,
  };

  const server = http.createServer(async (req, res) => {
    const rawBody = await readRequestBody(req);
    const parsedUrl = new URL(req.url ?? '/', origin);
    requests.push({
      method: req.method,
      rawUrl: req.url,
      pathname: parsedUrl.pathname,
      headers: { ...req.headers },
    });

    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === 'string') headers.set(k, v);
      else if (Array.isArray(v)) headers.set(k, v.join(', '));
    }
    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'GET' && parsedUrl.pathname === '/.well-known/oauth-protected-resource/mcp') {
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ resource: `${origin}/mcp`, authorization_servers: [origin] }));
      return;
    }
    if (method === 'GET' && parsedUrl.pathname === '/.well-known/oauth-authorization-server') {
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        issuer: origin,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        device_authorization_endpoint: `${origin}/device_authorization`,
        grant_types_supported: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:device_code'],
        code_challenge_methods_supported: ['S256'],
      }));
      return;
    }
    const webReq = new Request(`${origin}${req.url ?? '/'}`, {
      method,
      headers,
      ...(method === 'GET' || method === 'HEAD' || rawBody.byteLength === 0 ? {} : { body: rawBody }),
    });
    const webRes = await serveApi(webReq, host);
    res.statusCode = webRes.status;
    for (const [k, v] of webRes.headers.entries()) {
      res.setHeader(k, v);
    }
    const respBuf = Buffer.from(await webRes.arrayBuffer());
    res.end(respBuf);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  closers.push(() => new Promise((resolve) => server.close(resolve)));
  return { origin, requests, registry, project: created.project };
}

async function startStaticDirServer(rootDir) {
  const mimeOf = (filePath) => {
    if (filePath.endsWith('.js') || filePath.endsWith('.mjs')) return 'application/javascript; charset=utf-8';
    if (filePath.endsWith('.css')) return 'text/css; charset=utf-8';
    if (filePath.endsWith('.json')) return 'application/json; charset=utf-8';
    if (filePath.endsWith('.html')) return 'text/html; charset=utf-8';
    return 'application/octet-stream';
  };

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const rel = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, '');
    if (rel.includes('..')) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    const abs = path.join(rootDir, rel || 'index.html');
    if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    res.writeHead(200, {
      'content-type': mimeOf(abs),
      'access-control-allow-origin': '*',
    });
    fs.createReadStream(abs).pipe(res);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  closers.push(() => new Promise((resolve) => server.close(resolve)));
  return { origin };
}

function copyTsLibsIntoMemoryFs(mfs) {
  const tsLibDir = path.dirname(require.resolve('typescript'));
  for (const file of fs.readdirSync(tsLibDir)) {
    if (file.startsWith('lib.es') && file.endsWith('.d.ts')) {
      mfs.set(`/ts-lib/${file}`, fs.readFileSync(path.join(tsLibDir, file)));
    }
  }
}

function assertCleanPackageManifest(pkg, label) {
  expect(typeof pkg.name === 'string' && pkg.name.length > 0, `${label}: missing name`).toBe(true);
  expect(/^\d+\.\d+\.\d+$/.test(pkg.version ?? ''), `${label}: non-semver version`).toBe(true);
  expect(pkg.exports && typeof pkg.exports === 'object' && !Array.isArray(pkg.exports), `${label}: missing exports`).toBe(true);
  expect(pkg.mosetta && typeof pkg.mosetta === 'object' && !Array.isArray(pkg.mosetta), `${label}: missing mosetta`).toBe(true);
  for (const key of FORBIDDEN_PALETTE_KEYS) {
    expect(pkg[key], `${label}: forbidden root ${key}`).toBeUndefined();
    expect(pkg.mosetta[key], `${label}: forbidden mosetta.${key}`).toBeUndefined();
  }
  expect(pkg.mosetta.id, `${label}: forbidden mosetta.id`).toBeUndefined();
  expect(pkg.mosetta.type, `${label}: forbidden mosetta.type`).toBeUndefined();
  expect(HOST_URL_RE.test(JSON.stringify(pkg)), `${label}: host URL in package.json`).toBe(false);
}

function collectBlueprintRefs(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (typeof node.reference === 'string') out.push(node.reference);
  if (Array.isArray(node.children)) {
    for (const child of node.children) collectBlueprintRefs(child, out);
  }
  if (node.root && typeof node.root === 'object') collectBlueprintRefs(node.root, out);
  return out;
}

describe('Tier 3: Pairwise combinatorial matrix across package-native palette contracts', () => {
  it('T3-01 unscoped x Form 1 (explicit+adjacent) x dependencies x CSS scoping + deps/<spec>@<ver> subpath', async () => {
    const wsDir = tracker.makeTempDir('pnp-t3-01-');
    const fmtDir = path.join(wsDir, 'vendor', 'fmt-kit');
    const kitDir = path.join(wsDir, 'packages', 'ui-basics');
    const appDir = path.join(wsDir, 'apps', 'storefront');
    const stubs = createMinimalFrameworkStubs(wsDir);

    writeFiles(fmtDir, {
      'package.json': JSON.stringify({
        name: 'fmt-kit',
        version: '2.1.0',
        type: 'module',
        exports: { './money': './money.js' },
      }, null, 2),
      'money.js': 'export const formatUsd = (cents) => `$${(cents / 100).toFixed(2)}`;\n',
    });

    createPalettePackage(kitDir, {
      name: 'ui-basics',
      version: '0.4.0',
      dependencies: stubs.dependencyVersions,
      exports: { './pill': './tiles/pill/pill.component.tsx' },
      mosetta: { title: 'UI Basics' },
      fileMap: { 'tiles/pill/pill.component.tsx': componentSource('BasicPill') },
    });

    createPalettePackage(appDir, {
      name: 'storefront',
      version: '1.2.0',
      dependencies: {
        ...stubs.dependencyVersions,
        'ui-basics': 'workspace:*',
        'fmt-kit': '^2.1.0',
      },
      exports: { './hero': './tiles/hero/hero.component.tsx' },
      mosetta: { title: 'Storefront' },
      fileMap: {
        'tiles/hero/hero.component.tsx': componentSource('StoreHero', {
          cssImport: './hero.styles.css',
          depImport: "import { formatUsd } from 'fmt-kit/money';",
          depExpr: 'formatUsd(1999)',
        }),
        'tiles/hero/hero.styles.css': stylesSource('.hero-card', 'rgb(12, 34, 56)'),
        'tiles/hero/hero.server.ts': serverSource('heroLoad'),
      },
    });

    writePnpmLockfile(wsDir, {
      importers: {
        'apps/storefront': {
          dependencies: {
            ...stubs.linkedPackages,
            'ui-basics': kitDir,
            'fmt-kit': fmtDir,
          },
        },
        'packages/ui-basics': { dependencies: stubs.linkedPackages },
      },
    });

    const { state } = await buildInMemory(appDir, { mode: 'production' });
    const pubCatalog = readThreeTierCatalogFromMemFs(state.fs, 'public');
    const privCatalog = readThreeTierCatalogFromMemFs(state.fs, 'private');

    expect(state.fs.get('public/storefront@1.2.0/hero/hero.component.js')).toBeTruthy();
    expect(state.fs.get('public/ui-basics@0.4.0/pill/pill.component.js')).toBeTruthy();
    expect(state.fs.get('public/deps/fmt-kit@2.1.0/money.js')).toContain('formatUsd');
    expect(state.fs.get('private/storefront@1.2.0/hero/hero.server.mjs')).toBeTruthy();

    const css = state.fs.get('public/storefront@1.2.0/hero/hero.styles.css');
    const expectedScope = tileScopeClass('storefront@1.2.0/hero');
    expect(css).toContain(`.${expectedScope} .hero-card`);

    expect(pubCatalog.some((d) => d.id === 'storefront@1.2.0/hero/component')).toBe(true);
    expect(pubCatalog.some((d) => d.id === 'ui-basics@0.4.0/pill/component')).toBe(true);
    expect(pubCatalog.some((d) => d.id === 'deps/fmt-kit@2.1.0/money')).toBe(true);
    expect(privCatalog.some((d) => d.id === 'storefront@1.2.0/hero/server')).toBe(true);
    expect([...state.fs.files.keys()].some((k) => k.includes(`/${LEGACY_MODULES_DIR}/`) || LEGACY_NS_RE.test(k))).toBe(false);
  }, COLD_BUILD_TIMEOUT);

  it('T3-02 scoped @scope/pkg x Form 2 (conditional mosetta:*) x devDependencies (dev vs prod) x startDev HTTP + CSS scoping', async () => {
    const wsDir = tracker.makeTempDir('pnp-t3-02-');
    const devKitDir = path.join(wsDir, 'packages', 'dev-inspector');
    const portalDir = path.join(wsDir, 'apps', 'portal');
    const stubs = createMinimalFrameworkStubs(wsDir);

    createPalettePackage(devKitDir, {
      name: '@acme/dev-inspector',
      version: '0.2.0',
      dependencies: stubs.dependencyVersions,
      exports: {
        './panel': {
          'mosetta:component': './src/panel/view.tsx',
          'mosetta:styles': './src/panel/panel.css',
        },
      },
      mosetta: { title: 'Dev Inspector' },
      fileMap: {
        'src/panel/view.tsx': componentSource('InspectorPanel', { cssImport: './panel.css' }),
        'src/panel/panel.css': stylesSource('.inspector-box', 'rgb(50, 60, 70)'),
      },
    });

    createPalettePackage(portalDir, {
      name: '@acme/portal',
      version: '0.5.0',
      dependencies: stubs.dependencyVersions,
      devDependencies: { '@acme/dev-inspector': 'workspace:*' },
      exports: {
        './card': {
          'mosetta:component': './src/card/view.tsx',
          'mosetta:styles': './src/card/card.css',
          'mosetta:server': './src/card/actions.ts',
        },
      },
      mosetta: { title: 'Acme Portal' },
      fileMap: {
        'src/card/view.tsx': componentSource('PortalCard', { cssImport: './card.css' }),
        'src/card/card.css': stylesSource('.portal-card', 'rgb(10, 20, 30)'),
        'src/card/actions.ts': serverSource('portalSave'),
      },
    });

    writePnpmLockfile(wsDir, {
      importers: {
        'apps/portal': {
          dependencies: stubs.linkedPackages,
          devDependencies: { '@acme/dev-inspector': devKitDir },
        },
        'packages/dev-inspector': { dependencies: stubs.linkedPackages },
      },
    });

    const prod = await buildInMemory(portalDir, { mode: 'production' });
    const prodCatalog = readThreeTierCatalogFromMemFs(prod.state.fs, 'public');
    expect(prodCatalog.some((d) => d.id.startsWith('@acme/dev-inspector@'))).toBe(false);
    expect(prodCatalog.some((d) => d.id === '@acme/portal@0.5.0/card/component')).toBe(true);

    const { startDev } = await importCliDev();
    const { nodeBinding } = await importBuildBinding();
    const port = await freePort();
    expect(port).toBeGreaterThan(0);

    const dev = await startDev({
      ...nodeBinding,
      root: portalDir,
      contentRoot: portalDir,
      port,
      typecheck: false,
      quiet: true,
    });
    closers.push(() => dev.shutdown());

    const portalRes = await fetch(`${dev.origin}/@acme/portal@0.5.0/card/card.component.js`);
    expect(portalRes.status).toBe(200);
    const devKitRes = await fetch(`${dev.origin}/@acme/dev-inspector@0.2.0/panel/panel.component.js`);
    expect(devKitRes.status).toBe(200);
    const privRes = await fetch(`${dev.origin}/@acme/portal@0.5.0/card/card.server.mjs`);
    expect(privRes.status).toBe(404);

    const cssRes = await fetch(`${dev.origin}/@acme/portal@0.5.0/card/card.styles.css`);
    expect(cssRes.status).toBe(200);
    const cssText = await cssRes.text();
    expect(cssText).toContain(`.${tileScopeClass('@acme/portal@0.5.0/card')} .portal-card`);
    expect(cssText).not.toContain('.@acme');
  }, COLD_BUILD_TIMEOUT);

  it('T3-03 unscoped x Form 2 (conditional mosetta:*) x excludeLibraries x JSDOM passive factory + DefaultRootComponent', async () => {
    const wsDir = tracker.makeTempDir('pnp-t3-03-');
    const sharedKitDir = path.join(wsDir, 'packages', 'shared-kit');
    const readerDir = path.join(wsDir, 'apps', 'docs-reader');
    const stubs = createMinimalFrameworkStubs(wsDir);

    createPalettePackage(sharedKitDir, {
      name: '@acme/shared-kit',
      version: '0.3.0',
      dependencies: stubs.dependencyVersions,
      exports: {
        '.': './src/index.js',
        './hidden': { 'mosetta:component': './src/hidden/view.tsx' },
      },
      mosetta: { title: 'Shared Kit' },
      fileMap: {
        'src/index.js': 'export const sharedGreeting = (name) => `Hello:${name}`;\n',
        'src/hidden/view.tsx': componentSource('HiddenTile'),
      },
    });

    createPalettePackage(readerDir, {
      name: 'docs-reader',
      version: '1.0.0',
      dependencies: { ...stubs.dependencyVersions, '@acme/shared-kit': 'workspace:*' },
      exports: {
        './article': {
          'mosetta:component': './src/article/view.tsx',
          'mosetta:styles': './src/article/article.css',
        },
      },
      mosetta: { title: 'Docs Reader', excludeLibraries: ['@acme/shared-kit'] },
      fileMap: {
        'src/article/view.tsx': componentSource('Article', {
          cssImport: './article.css',
          depImport: "import { sharedGreeting } from '@acme/shared-kit';",
          depExpr: "sharedGreeting('Reader')",
          useJsx: false,
        }),
        'src/article/article.css': stylesSource('.article-body', 'rgb(7, 8, 9)'),
      },
    });

    writePnpmLockfile(wsDir, {
      importers: {
        'apps/docs-reader': {
          dependencies: { ...stubs.linkedPackages, '@acme/shared-kit': sharedKitDir },
        },
        'packages/shared-kit': { dependencies: stubs.linkedPackages },
      },
    });

    const { state } = await buildInMemory(readerDir, { mode: 'production' });
    const pubCatalog = readThreeTierCatalogFromMemFs(state.fs, 'public');
    expect(pubCatalog.some((d) => d.id.startsWith('@acme/shared-kit@0.3.0/hidden'))).toBe(false);
    expect(pubCatalog.some((d) => d.id === 'docs-reader@1.0.0/article/component')).toBe(true);
    expect(pubCatalog.some((d) => d.id === 'deps/@acme/shared-kit@0.3.0')).toBe(true);

    const bundleTmp = tracker.makeTempDir('pnp-t3-03-dom-');
    const mountSource = [
      "import React from 'react';",
      "import { createRoot } from 'react-dom/client';",
      "import { DefaultRootComponent, NODE_ID_ATTRIBUTE, defineComponentSide, tileScopeClass } from '@mosetta/react';",
      "import { createModuleLoader } from '@mosetta/runtime/loader';",
      "import { MODULES_HOLDER_GLOBAL } from '@mosetta/runtime/client';",
      'export async function mountEmitted(articleJs, sharedJs) {',
      '  const registry = {};',
      '  const prev = globalThis.__mosetta__;',
      '  globalThis.__mosetta__ = registry;',
      '  try {',
      '    new Function(sharedJs)();',
      '    new Function(articleJs)();',
      '    const loader = createModuleLoader({',
      "      base: 'https://cdn.test/',",
      '      registry,',
      '      substitutions: new Map([',
      "        ['react', React],",
      "        ['@mosetta/react', { defineComponentSide }],",
      '      ]),',
      '    });',
      "    const loaded = await loader.import('docs-reader@1.0.0/article/component');",
      '    const ref = "docs-reader@1.0.0/article";',
      '    (globalThis as Record<string, unknown>)[MODULES_HOLDER_GLOBAL] = {',
      '      getModule: (r: string) => (r === ref ? { reference: r, module: loaded.default } : undefined),',
      '    };',
      '    const tree = { id: "root", reference: "docs-reader@1.0.0/root", pattern: "/", children: [{ id: "n1", reference: ref, settings: {}, children: [] }] };',
      '    const host = document.createElement("div");',
      '    document.body.appendChild(host);',
      '    const root = createRoot(host);',
      '    try {',
      '      root.render(<DefaultRootComponent moduleTreeNode={tree} />);',
      '      for (let i = 0; i < 60; i += 1) {',
      '        if (host.querySelector(`[${NODE_ID_ATTRIBUTE}="n1"]`)) break;',
      '        await new Promise((r) => setTimeout(r, 10));',
      '      }',
      '      const el = host.querySelector(`[${NODE_ID_ATTRIBUTE}="n1"]`);',
      '      return { text: host.textContent, cls: el?.getAttribute("class") ?? null, expected: tileScopeClass(ref) };',
      '    } finally {',
      '      root.unmount();',
      '      await new Promise((r) => setImmediate(r));',
      '      await new Promise((r) => setTimeout(r, 10));',
      '    }',
      '  } finally {',
      '    globalThis.__mosetta__ = prev;',
      '  }',
      '}',
    ].join('\n');

    const built = await esbuild.build({
      stdin: {
        contents: mountSource,
        resolveDir: path.join(MOSETTA_ROOT, 'packages', 'integration-tests', 'test'),
        loader: 'tsx',
      },
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      write: false,
      alias: REACT_ALIAS,
      tsconfigRaw: { compilerOptions: { experimentalDecorators: true, jsx: 'react-jsx' } },
    });
    const outMjs = path.join(bundleTmp, 'mount.mjs');
    fs.writeFileSync(outMjs, built.outputFiles[0].text, 'utf8');

    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://cdn.test/', pretendToBeVisual: true });
    const restore = swapGlobals(dom);
    try {
      const mod = await import(pathToFileURL(outMjs).href);
      const articleJs = state.fs.get('public/docs-reader@1.0.0/article/article.component.js');
      const sharedJs = state.fs.get('public/deps/@acme/shared-kit@0.3.0/shared-kit@0.3.0.js');
      const result = await mod.mountEmitted(articleJs, sharedJs);
      expect(result.text).toContain('Hello:Reader');
      expect(result.cls).toBe(result.expected);
      expect(result.cls).toBe(tileScopeClass('docs-reader@1.0.0/article'));
    } finally {
      restore();
    }
  }, COLD_BUILD_TIMEOUT);

  it('T3-04 scoped @scope/pkg x Form 3 (wildcard "./*" + explicit override) x dependencies x deps/ foreign CSS neutralization + StylesheetInjector', async () => {
    const wsDir = tracker.makeTempDir('pnp-t3-04-');
    const baseCssDir = path.join(wsDir, 'vendor', 'base-css');
    const wildDir = path.join(wsDir, 'packages', 'wild-ui');
    const stubs = createMinimalFrameworkStubs(wsDir);

    writeFiles(baseCssDir, {
      'package.json': JSON.stringify({
        name: '@acme/base-css',
        version: '1.0.0',
        exports: { './reset.css': './reset.css' },
      }, null, 2),
      'reset.css': 'body { margin: 0; }\n.reset-box { box-sizing: border-box; }\n',
    });

    createPalettePackage(wildDir, {
      name: '@acme/wild-ui',
      version: '0.8.0',
      dependencies: { ...stubs.dependencyVersions, '@acme/base-css': '^1.0.0' },
      linkedDependencies: { ...stubs.linkedPackages, '@acme/base-css': baseCssDir },
      includeLockfile: true,
      exports: {
        './card': './custom/card.component.tsx',
        './*': './tiles/*/index.component.tsx',
      },
      mosetta: { title: 'Wild UI' },
      fileMap: {
        'custom/card.component.tsx': componentSource('ExplicitWildCard', {
          cssImport: '@acme/base-css/reset.css',
        }),
        'custom/card.styles.css': stylesSource('.wild-card', 'rgb(1, 2, 3)'),
        'tiles/card/index.component.tsx': componentSource('ShadowedWildCard'),
        'tiles/pill/index.component.tsx': componentSource('WildPill'),
      },
    });

    const { state } = await buildInMemory(wildDir, { mode: 'production' });
    const pubCatalog = readThreeTierCatalogFromMemFs(state.fs, 'public');
    const cardJs = state.fs.get('public/@acme/wild-ui@0.8.0/card/card.component.js');
    expect(cardJs).toContain('ExplicitWildCard');
    expect(cardJs).not.toContain('ShadowedWildCard');
    expect(state.fs.get('public/@acme/wild-ui@0.8.0/pill/pill.component.js')).toContain('WildPill');

    const resetCss = state.fs.get('public/deps/@acme/base-css@1.0.0/reset.css');
    expect(resetCss).toContain('.mosetta-neutralized-global body');
    expect(resetCss).not.toContain(tileScopeClass('@acme/wild-ui@0.8.0/card'));

    const { StylesheetInjector, TileCatalogIndex } = await importRuntimeBootstrap();
    const realmCatalog = Object.fromEntries(pubCatalog.map((d) => [d.id, d]));
    const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: 'https://cdn.test/' });
    closers.push(() => dom.window.close());

    const index = new TileCatalogIndex({ base: 'https://cdn.test/', realmCatalog, sources: {}, placed: {} });
    const injector = new StylesheetInjector(index, dom.window.document, 20);
    await injector.ensureCss('@acme/wild-ui@0.8.0/card/component', 'https://cdn.test/');

    const hrefs = [...dom.window.document.querySelectorAll('link[rel="stylesheet"]')].map((el) => el.getAttribute('href'));
    const depIdx = hrefs.findIndex((h) => h?.includes('deps/@acme/base-css@1.0.0/reset.css'));
    const tileIdx = hrefs.findIndex((h) => h?.includes('@acme/wild-ui@0.8.0/card/card.styles.css'));
    expect(depIdx).toBeGreaterThanOrEqual(0);
    expect(tileIdx).toBeGreaterThan(depIdx);
  }, COLD_BUILD_TIMEOUT);

  it('T3-05 unscoped x Form 3 (wildcard "./*") x devDependencies + excludeLibraries x CLI --standalone HTML boot', async () => {
    const wsDir = tracker.makeTempDir('pnp-t3-05-');
    const outDir = tracker.makeTempDir('pnp-t3-05-out-');
    const devOverlayDir = path.join(wsDir, 'packages', 'dev-overlay');
    const legacyWidgetsDir = path.join(wsDir, 'packages', 'legacy-widgets');
    const appDir = path.join(wsDir, 'apps', 'shop-demo');
    const stubs = createMinimalFrameworkStubs(wsDir);

    createPalettePackage(devOverlayDir, {
      name: 'dev-overlay',
      version: '0.1.0',
      dependencies: stubs.dependencyVersions,
      exports: { './panel': './tiles/panel/panel.component.tsx' },
      mosetta: { title: 'Dev Overlay' },
      fileMap: { 'tiles/panel/panel.component.tsx': componentSource('OverlayPanel') },
    });

    createPalettePackage(legacyWidgetsDir, {
      name: 'legacy-widgets',
      version: '0.1.0',
      dependencies: stubs.dependencyVersions,
      exports: { './ticker': './tiles/ticker/ticker.component.tsx' },
      mosetta: { title: 'Legacy Widgets' },
      fileMap: { 'tiles/ticker/ticker.component.tsx': componentSource('Ticker') },
    });

    createPalettePackage(appDir, {
      name: 'shop-demo',
      version: '0.2.0',
      dependencies: { ...stubs.dependencyVersions, 'legacy-widgets': 'workspace:*' },
      devDependencies: { 'dev-overlay': 'workspace:*' },
      exports: { './*': './tiles/*/index.component.tsx' },
      mosetta: { title: 'Shop Demo', excludeLibraries: ['legacy-widgets'] },
      fileMap: {
        'tiles/home/index.component.tsx': componentSource('ShopHome', { cssImport: './index.styles.css' }),
        'tiles/home/index.script.tsx': scriptSource(),
        'tiles/home/index.styles.css': stylesSource('.shop-home', 'rgb(4, 5, 6)'),
        'pages/home/page.json': JSON.stringify({ live: 1 }, null, 2),
        'pages/home/versions/1.json': JSON.stringify({
          id: 'home',
          pattern: '/',
          title: 'Home',
          reference: 'shop-demo@0.2.0/home',
          settings: {},
          children: [],
        }, null, 2),
      },
    });

    writePnpmLockfile(wsDir, {
      importers: {
        'apps/shop-demo': {
          dependencies: { ...stubs.linkedPackages, 'legacy-widgets': legacyWidgetsDir },
          devDependencies: { 'dev-overlay': devOverlayDir },
        },
        'packages/dev-overlay': { dependencies: stubs.linkedPackages },
        'packages/legacy-widgets': { dependencies: stubs.linkedPackages },
      },
    });

    const buildRes = await buildPaletteViaCli({ rootDir: appDir, outDir });
    expect(buildRes.status, buildRes.stderr || buildRes.stdout).toBe(0);

    const pubCatalog = readPublicModulesManifest(outDir);
    expect(pubCatalog.some((d) => d.id.startsWith('dev-overlay@'))).toBe(false);
    expect(pubCatalog.some((d) => d.id.startsWith('legacy-widgets@'))).toBe(false);
    expect(pubCatalog.some((d) => d.id === 'shop-demo@0.2.0/home/component')).toBe(true);

    const html = fs.readFileSync(path.join(outDir, 'public', 'home.html'), 'utf8');
    expect(html).toContain('shop-demo@0.2.0/home/loader.js');
    expect(html).toContain('shop-demo@0.2.0/home/home.script.js');
    expect(html).toContain('shop-demo@0.2.0/home/home.styles.css');
    expect(html).not.toContain(`/${LEGACY_MODULES_DIR}/`);
    expect(LEGACY_NS_RE.test(html)).toBe(false);
  }, COLD_BUILD_TIMEOUT);

  it('T3-06 .mosetta/publish.json x scoped @scope/pkg x mosetta push x real serveApi + MemoryRegistry raw @scope/pkg route', async () => {
    const host = await startRealApiHostServer({ subdomain: 'cloud-kit-site', defaultBrand: '@acme/cloud-kit' });
    const rootDir = tracker.makeTempDir('pnp-t3-06-');
    const cfgDir = tracker.makeTempDir('pnp-t3-06-cfg-');
    const token = makeProgramJwt({ issuer: host.origin });

    createPalettePackage(rootDir, {
      name: '@acme/cloud-kit',
      version: '0.3.0',
      includeFrameworkStubs: true,
      includeLockfile: true,
      exports: { './card': './tiles/card/card.component.tsx' },
      mosetta: { title: 'Cloud Kit' },
      fileMap: {
        'tiles/card/card.component.tsx': componentSource('CloudCard'),
        '.mosetta/publish.json': JSON.stringify({
          targets: {
            default: {
              cabinet: host.origin,
              api: host.origin,
              authOrigins: [host.origin],
              target: 'palettes/@acme/cloud-kit',
              project: host.project.namespace,
            },
          },
        }, null, 2),
      },
    });
    const pkgBefore = fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8');

    const pushRes = await runMosettaCli(
      ['push', '--root', rootDir, '--no-typecheck', '--json'],
      {
        cwd: rootDir,
        env: isolatedCliEnv({
          MOSETTA_CONFIG_DIR: cfgDir,
          MOSETTA_TOKEN: token,
          MOSETTA_AUTH_ORIGINS: host.origin,
        }),
      },
    );
    expect(pushRes.status, pushRes.stderr || pushRes.stdout).toBe(0);

    const seenPaths = host.requests.map((r) => `${r.method} ${r.pathname}`);
    expect(seenPaths.some((p) => p === 'GET /v1/palettes/@acme/cloud-kit/released')).toBe(true);
    expect(seenPaths.some((p) => p === 'POST /v1/code/palettes/@acme/cloud-kit/plan')).toBe(true);
    expect(seenPaths.some((p) => p === 'POST /v1/code/palettes/@acme/cloud-kit/push')).toBe(true);

    const updatedProj = await host.registry.byId(host.project.id);
    expect(updatedProj?.palettes).toContain('@acme/cloud-kit');
    expect(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')).toBe(pkgBefore);
    expect(fs.existsSync(path.join(rootDir, LEGACY_MANIFEST_NAME))).toBe(false);
  }, COLD_BUILD_TIMEOUT);

  it('T3-07 MOSETTA_* env (file-free) x scoped @scope/pkg x mosetta push --draft x serveApi %40scope%2Fpkg + <pkg>:<draft>', async () => {
    const host = await startRealApiHostServer({
      subdomain: 'env-kit-site',
      defaultBrand: '@acme/env-kit',
      releasedIds: ['@acme/env-kit@1.0.0/__palette__/distribution'],
      nextVersion: '1.0.1',
    });
    const rootDir = tracker.makeTempDir('pnp-t3-07-');
    const cfgDir = tracker.makeTempDir('pnp-t3-07-cfg-');
    const token = makeProgramJwt({ issuer: host.origin });

    createPalettePackage(rootDir, {
      name: '@acme/env-kit',
      version: '1.0.0',
      includeFrameworkStubs: true,
      includeLockfile: true,
      exports: { './card': './tiles/card/card.component.tsx' },
      mosetta: { title: 'Env Kit' },
      fileMap: { 'tiles/card/card.component.tsx': componentSource('EnvCard') },
    });

    const draftRes = await runMosettaCli(
      ['push', '--root', rootDir, '--draft', '--channel', 'pr-7', '--no-typecheck', '--json'],
      {
        cwd: rootDir,
        env: isolatedCliEnv({
          CI: 'true',
          MOSETTA_CONFIG_DIR: cfgDir,
          MOSETTA_CABINET: host.origin,
          MOSETTA_API: host.origin,
          MOSETTA_TARGET: 'palettes/@acme/env-kit',
          MOSETTA_PROJECT: host.project.namespace,
          MOSETTA_AUTH_ORIGINS: host.origin,
          MOSETTA_TOKEN: token,
        }),
      },
    );
    expect(draftRes.status, draftRes.stderr || draftRes.stdout).toBe(0);
    const json = lastJsonLine(draftRes.stdout);
    expect(json.override).toBe('@acme/env-kit:pr-7-v1');
    expect(fs.existsSync(path.join(rootDir, '.mosetta', 'publish.json'))).toBe(false);

    const encodedRes = await fetch(`${host.origin}/v1/code/palettes/%40acme%2Fenv-kit/draft`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'x-mosetta-project': host.project.namespace,
      },
      body: JSON.stringify({ channel: 'pr-7' }),
    });
    expect(encodedRes.status).toBe(200);
    const encodedBody = await encodedRes.json();
    expect(encodedBody.look).toContain(encodeURIComponent('@acme/env-kit:pr-7-v1'));

    const { overlayOf, overridesOf, parsePreviewOverride, withOverrides } = await importServerPreviewOverride();
    const parsed = parsePreviewOverride('@acme/env-kit:pr-7-v1');
    const overlay = overlayOf(parsed, '@acme/env-kit', 'pr-7-v1', {
      public: [{ id: '@acme/env-kit@1.0.1/card/component', dependencies: [] }],
      private: [],
    });
    const led = withOverrides({ id: 'home', reference: '@acme/env-kit@1.0.0/card', children: [] }, overridesOf([overlay]));
    expect(led.reference).toBe('@acme/env-kit@1.0.1/card');
  }, COLD_BUILD_TIMEOUT);

  it('T3-08 CLI flags (--cabinet/--api/--target-path) x unscoped x mosetta push --draft & mosetta push x serveApi + MemoryRegistry', async () => {
    const host = await startRealApiHostServer({
      subdomain: 'marketing-site',
      defaultBrand: 'marketing-site',
      nextVersion: '2.0.1',
    });
    const rootDir = tracker.makeTempDir('pnp-t3-08-');
    const cfgDir = tracker.makeTempDir('pnp-t3-08-cfg-');
    const token = makeProgramJwt({ issuer: host.origin });

    createPalettePackage(rootDir, {
      name: 'marketing-site',
      version: '2.0.0',
      includeFrameworkStubs: true,
      includeLockfile: true,
      exports: { './banner': './tiles/banner/banner.component.tsx' },
      mosetta: { title: 'Marketing Site' },
      fileMap: { 'tiles/banner/banner.component.tsx': componentSource('MktBanner') },
    });

    const targetFlags = [
      '--cabinet',
      host.origin,
      '--api',
      host.origin,
      '--target-path',
      'palettes/marketing-site',
      '--project',
      host.project.namespace,
      '--auth-origin',
      host.origin,
    ];
    const env = isolatedCliEnv({ MOSETTA_CONFIG_DIR: cfgDir, MOSETTA_TOKEN: token });

    const draftRes = await runMosettaCli(
      ['push', '--root', rootDir, '--draft', '--channel', 'mr-8', '--no-typecheck', '--json', ...targetFlags],
      { cwd: rootDir, env },
    );
    expect(draftRes.status, draftRes.stderr || draftRes.stdout).toBe(0);
    expect(lastJsonLine(draftRes.stdout).override).toBe('marketing-site:mr-8-v1');

    const pushRes = await runMosettaCli(
      ['push', '--root', rootDir, '--no-typecheck', '--json', ...targetFlags],
      { cwd: rootDir, env },
    );
    expect(pushRes.status, pushRes.stderr || pushRes.stdout).toBe(0);

    const proj = await host.registry.byId(host.project.id);
    expect(proj?.palettes).toContain('marketing-site');
    expect(fs.existsSync(path.join(rootDir, '.mosetta', 'publish.json'))).toBe(false);
  }, COLD_BUILD_TIMEOUT);

  it('T3-09 MOSETTA_* env + CLI flags precedence x scoped @scope/pkg x mosetta deploy (S3) x VpsInternalLoopback (@scope/pkg & %40scope%2Fpkg)', async () => {
    const s3 = await startS3Fake({ publicBuckets: ['code'] });
    closers.push(() => s3.close());

    const deadPort = await freePort();
    const deadOrigin = `http://127.0.0.1:${deadPort}`;
    const host = await startRealApiHostServer({ subdomain: 'vps-bundle', defaultBrand: '@acme/vps-bundle' });
    const cfgDir = tracker.makeTempDir('pnp-t3-09-cfg-');
    const token = makeProgramJwt({ issuer: host.origin });

    const rootDir = tracker.makeTempDir('pnp-t3-09-');
    const credentials = { accessKeyId: 'test-key', secretAccessKey: 'test-secret-0123456789abcdef' };
    const s3Of = (bucket) => ({ transport: 's3', endpoint: `${s3.origin}/`, bucket, credentials });
    const providers = [
      { name: 'cdn', store: 'public-code', intent: 'read', connector: { transport: 'web', url: `${s3.origin}/code/` } },
      { name: 'cdn-upload', store: 'public-code', intent: 'read-write', connector: s3Of('code') },
      { name: 'private', store: 'private-code', intent: 'read-write', connector: s3Of('private') },
      { name: 'content', store: 'content', intent: 'read-write', connector: s3Of('site') },
    ];

    createPalettePackage(rootDir, {
      name: '@acme/vps-bundle',
      version: '0.3.0',
      includeFrameworkStubs: true,
      includeLockfile: true,
      exports: {
        './card': './tiles/card/card.component.tsx',
        './api': './tiles/api/api.server.ts',
      },
      mosetta: { title: 'VPS Bundle' },
      fileMap: {
        'tiles/card/card.component.tsx': componentSource('VpsCard'),
        'tiles/api/api.server.ts': serverSource('vpsPing'),
        '.mosetta/providers.stage.json': JSON.stringify(providers, null, 2),
      },
    });

    const dryRes = await runMosettaCli(
      [
        'push',
        '--root',
        rootDir,
        '--dry-run',
        '--no-typecheck',
        '--json',
        '--cabinet',
        host.origin,
        '--api',
        host.origin,
        '--target-path',
        'palettes/@acme/vps-bundle',
        '--project',
        host.project.namespace,
        '--auth-origin',
        host.origin,
      ],
      {
        cwd: rootDir,
        env: isolatedCliEnv({
          MOSETTA_CONFIG_DIR: cfgDir,
          MOSETTA_CABINET: deadOrigin,
          MOSETTA_API: deadOrigin,
          MOSETTA_TARGET: 'palettes/@acme/wrong-env',
          MOSETTA_AUTH_ORIGINS: deadOrigin,
          MOSETTA_TOKEN: token,
        }),
      },
    );
    expect(dryRes.status, dryRes.stderr || dryRes.stdout).toBe(0);
    expect(host.requests.some((r) => r.pathname === '/v1/code/palettes/@acme/vps-bundle/plan')).toBe(true);

    const deployRes = await runMosettaCli(
      ['deploy', '--root', rootDir, '--target', 'stage'],
      { cwd: rootDir, env: isolatedCliEnv({ MOSETTA_CONFIG_DIR: cfgDir }) },
    );
    expect(deployRes.status, deployRes.stderr || deployRes.stdout).toBe(0);

    const { VpsInternalLoopback } = await importVpsLoopback();
    const loopback = new VpsInternalLoopback({
      config: {
        env: {},
        codeOrigin: 'https://code.vps.test',
        cdnOrigin: 'https://cdn.vps.test',
        mediaCdnOrigin: 'https://cdn.vps.test',
        codeBucket: 'code',
        codePrivateBucket: 'private',
        projectsBucket: 'site',
        cdnBucket: 'cdn',
        s3InternalEndpoint: s3.origin,
        s3ProviderEndpoint: s3.origin,
        s3Region: 'garage',
        s3Credentials: credentials,
        s3PublicReadCredentials: { accessKeyId: 'fixture-public', secretAccessKey: 'fixture-public-read-secret' },
        garageWebEndpoint: null,
        garageWebDomain: '',
      },
      baseFetch: (url, init) => fetch(url, init),
      now: () => Date.now(),
      devIdp: null,
    });

    const rawRes = await loopback.fetch(new Request('https://code.vps.test/@acme/vps-bundle@0.3.0/card/card.component.js'));
    expect(rawRes.status).toBe(200);
    expect(await rawRes.text()).toContain('@acme/vps-bundle@0.3.0/card/component');

    const encRes = await loopback.fetch(new Request('https://code.vps.test/%40acme%2Fvps-bundle@0.3.0/card/card.component.js'));
    expect(encRes.status).toBe(200);
    expect(await encRes.text()).toContain('@acme/vps-bundle@0.3.0/card/component');
  }, COLD_BUILD_TIMEOUT);

  it('T3-10 scoped @scope/pkg x multi-segment server-action x boundaryHeaders x scoped permissions x scoped secret cascade + brandSecretName', async () => {
    const rootDir = tracker.makeTempDir('pnp-t3-10-');
    createPalettePackage(rootDir, {
      name: '@acme/pay-flow',
      version: '1.4.0',
      includeFrameworkStubs: true,
      includeLockfile: true,
      exports: { './forms/checkout': './tiles/forms/checkout.server.ts' },
      mosetta: {
        title: 'Acme Pay Flow',
        permissions: [
          { name: '@acme/pay-flow.charge', title: 'Charge', about: 'Charge payment', target: 'resource' },
        ],
        service: { grant: ['@code', '@acme/pay-flow/forms/checkout'] },
      },
      fileMap: {
        'tiles/forms/checkout.server.ts': serverSource('capture'),
      },
    });

    const { state } = await buildInMemory(rootDir, { mode: 'production' });
    const pubCatalog = readThreeTierCatalogFromMemFs(state.fs, 'public');
    const distDesc = pubCatalog.find((d) => d.id === '@acme/pay-flow@1.4.0/__palette__/distribution');
    expect(distDesc).toBeTruthy();

    const { fullServerTileId, serverActionRoute } = await importServerActionCore();
    const { actionLineInstruction } = await importServerSiteComposition();
    const { asDescriptor, outward } = await importServerBoundaryHeaders();
    const { PermissionCatalogue } = await importContentPermissionCatalogue();
    const { AccessPolicy, COMMON_SCOPE, RolePolicy } = await importIdentityPolicy();
    const { MemorySecrets, ProjectSecrets, aesGcmSealer } = await importServerSecrets();
    const { ServiceProtocolCodec } = await importServicesCodec();
    const { PublisherServiceInvocation } = await importServicesInvocation();

    const fullId = fullServerTileId({ namespace: '@acme/pay-flow', name: 'forms/checkout', version: '1.4.0' });
    const route = serverActionRoute(fullId, 'capture');
    expect(route).toBe('/api/server-action/@acme/pay-flow@1.4.0/forms/checkout/server/capture');

    const instr = actionLineInstruction(route, [], [], [], {
      entities: [],
      catalog: {},
      graph: {},
      privateTileHostOf: new Map([[fullId, 'host']]),
      privateCatalog: { [fullId]: { id: fullId, integrity: 'sha256-pay' } },
    });
    expect(instr.cacheId).toBe(`sa:${fullId}`);
    expect(asDescriptor({ id: fullId })).toEqual({ id: fullId, integrity: undefined, assets: [] });

    const outRes = outward(new Response('ok', { headers: { 'x-mosetta-matched-route': '/internal', 'x-ok': '1' } }));
    expect(outRes.headers.has('x-mosetta-matched-route')).toBe(false);
    expect(outRes.headers.get('x-ok')).toBe('1');

    const catalogue = PermissionCatalogue.fromDescriptors([distDesc]);
    expect(catalogue.get('@acme/pay-flow.charge')?.title).toBe('Charge');
    const roles = new RolePolicy(
      'p1',
      [{ projectId: 'p1', id: 'cashier', title: 'Cashier', allowances: [{ permission: '@acme/pay-flow.charge', scopeId: COMMON_SCOPE }], includes: [] }],
      [COMMON_SCOPE],
      [{ name: '@acme/pay-flow.charge', target: 'resource' }],
    );
    const policy = new AccessPolicy('p1', [COMMON_SCOPE]);
    expect(policy.can({ may: roles.expand([{ roleId: 'cashier' }]) }, '@acme/pay-flow.charge', COMMON_SCOPE)).toBe(true);

    const secrets = new ProjectSecrets(new MemorySecrets(), aesGcmSealer(async () => makeTestSealerKeyB64()));
    await secrets.set('p1', { scope: '/', name: 'GATEWAY_KEY', value: 'root-gw', secret: true }, 'u_1');
    await secrets.set('p1', { scope: '/@acme/pay-flow', name: 'GATEWAY_KEY', value: 'pkg-gw', secret: true }, 'u_1');
    await secrets.set('p1', { scope: '/@acme/pay-flow/forms/checkout', name: 'GATEWAY_KEY', value: 'tile-gw', secret: true }, 'u_1');
    expect(await secrets.resolve('p1', '@acme/pay-flow', 'forms/checkout', 'GATEWAY_KEY')).toBe('tile-gw');
    expect(await secrets.resolve('p1', '@acme/pay-flow', 'other', 'GATEWAY_KEY')).toBe('pkg-gw');

    const secretKey = ServiceProtocolCodec.brandSecretName('@acme/pay-flow');
    expect(secretKey).toMatch(/^SERVICE_[A-Z0-9_]+$/);
    const grant = ServiceProtocolCodec.grantOf(distDesc.service?.grant ?? []);
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    const inv = new PublisherServiceInvocation(
      {
        consumerOrigin: 'https://consumer.test',
        consumerProjectId: 'p1',
        publisherOrigin: 'https://pub.test',
        brand: '@acme/pay-flow',
        version: '1.4.0',
        installation: 'ins_0123456789abcdef0123456789abcdef',
        grant,
        block: null,
      },
      {
        installations: { byId: async (id) => ({ id, status: 'active', consumer: 'https://consumer.test', brand: '@acme/pay-flow', version: '1.4.0', grant }) },
        connection: async () => ({ brand: '@acme/pay-flow', publisher: 'https://pub.test', installation: 'ins_0123456789abcdef0123456789abcdef', key: 'k', version: '1.4.0', grant, at: new Date().toISOString(), by: 'u_1' }),
        caller: async () => ({
          proof: { kind: 'delegated', personId: 'u_1', sessionId: 's_1', tokenId: 't_1', expiresAt: futureExp, via: ['service'] },
          person: { id: 'u_1', via: 'github', login: 'alice' },
          current: {
            kind: 'delegated',
            personId: 'u_1',
            sessionId: 's_1',
            tokenId: 't_1',
            projectId: 'p1',
            scopeIds: ['*'],
            cacheable: true,
            expiresAtMs: futureExp * 1000,
            may: [{ projectId: 'p1', permission: 'code.edit', scopeId: '*' }],
          },
        }),
        callback: async () => ({ fetch: async () => new Response('ok', { status: 200 }) }),
        code: async () => ({ projectId: 'p1', api: 'https://api.test', palette: '@acme/pay-flow' }),
      },
    );
    const admitted = await inv.admit(
      new Request(`https://pub.test${route}`, { method: 'POST' }),
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    expect(admitted.status).toBe(200);
  }, COLD_BUILD_TIMEOUT);

  it('T3-11 unscoped x multi-segment server-action x boundaryHeaders x unscoped permissions x unscoped secret isolation vs scoped', async () => {
    const { fullServerTileId, serverActionRoute } = await importServerActionCore();
    const { actionLineInstruction } = await importServerSiteComposition();
    const { inwardHeaders } = await importServerBoundaryHeaders();
    const { PermissionCatalogue } = await importContentPermissionCatalogue();
    const { MemorySecrets, ProjectSecrets, aesGcmSealer } = await importServerSecrets();
    const { ServiceProtocolCodec } = await importServicesCodec();

    const fullId = fullServerTileId({ namespace: 'billing', name: 'v2/invoice', version: '1.0.0' });
    const route = serverActionRoute(fullId, 'issue');
    expect(route).toBe('/api/server-action/billing@1.0.0/v2/invoice/server/issue');

    const instr = actionLineInstruction(route, [], [], [], {
      entities: [],
      catalog: {},
      graph: {},
      privateTileHostOf: new Map([[fullId, 'host']]),
      privateCatalog: { [fullId]: { id: fullId, integrity: 'sha256-bill' } },
    });
    expect(instr.cacheId).toBe(`sa:${fullId}`);

    const cleanHeaders = inwardHeaders(new Headers({
      'x-mosetta-preview-override': 'billing:pr-1',
      cookie: 'mosetta-look=1; lang=en',
    }));
    expect(cleanHeaders.has('x-mosetta-preview-override')).toBe(false);
    expect(cleanHeaders.get('cookie')).toBe('lang=en');

    const catalogue = new PermissionCatalogue([
      { brand: 'billing', permissions: [{ name: 'billing.issue', target: 'project', title: 'Issue', about: 'Issue invoice' }] },
    ]);
    expect(catalogue.get('billing.issue')?.title).toBe('Issue');

    const secrets = new ProjectSecrets(new MemorySecrets(), aesGcmSealer(async () => makeTestSealerKeyB64()));
    await secrets.set('p1', { scope: '/billing/v2/invoice', name: 'KEY', value: 'unscoped-tile', secret: true }, 'u_1');
    await secrets.set('p1', { scope: '/@acme/billing', name: 'KEY', value: 'scoped-pkg', secret: true }, 'u_1');
    expect(await secrets.resolve('p1', 'billing', 'v2/invoice', 'KEY')).toBe('unscoped-tile');
    expect(await secrets.resolve('p1', '@acme/billing', 'v2/invoice', 'KEY')).toBe('scoped-pkg');
    expect(ServiceProtocolCodec.brandSecretName('billing')).not.toBe(ServiceProtocolCodec.brandSecretName('@acme/billing'));
  });

  it('T3-12 @mosetta/docs x tileDocHref x docs.mjs check x <pkg>@live/<name>/prefab x <pkg>:<draft> override', async () => {
    const wsDir = tracker.makeTempDir('pnp-t3-12-');
    const kitDir = path.join(wsDir, 'packages', 'ui-kit');
    const docsDir = path.join(wsDir, 'apps', 'docs');
    const stubs = createMinimalFrameworkStubs(wsDir);

    createPalettePackage(kitDir, {
      name: '@acme/ui-kit',
      version: '0.5.0',
      dependencies: stubs.dependencyVersions,
      exports: { './badge': './tiles/badge/badge.component.tsx' },
      mosetta: { title: 'Acme UI Kit' },
      fileMap: {
        'tiles/badge/badge.component.tsx': componentSource('Badge', {
          docComment: '/**\n * @doc Kit Badge\n *\n * Badge block.\n */',
        }),
        'prefabs/heroBanner/prefab.json': JSON.stringify({ live: 1, type: 'unit' }, null, 2),
        'prefabs/heroBanner/versions/1.json': JSON.stringify({
          root: { reference: '@acme/ui-kit@0.5.0/badge', settings: {}, children: [] },
        }, null, 2),
      },
    });

    createPalettePackage(docsDir, {
      name: '@mosetta/docs',
      version: '0.0.11',
      privateFlag: true,
      dependencies: { ...stubs.dependencyVersions, '@acme/ui-kit': 'workspace:*' },
      exports: { './demo': './tiles/demo/demo.component.tsx' },
      mosetta: { title: 'Mosetta Docs' },
      fileMap: {
        'tiles/demo/demo.component.tsx': componentSource('DocsDemo', {
          docComment: '/**\n * @doc Docs Demo\n *\n * Uses {@link @acme/ui-kit/badge|Badge}.\n */',
        }),
      },
    });

    writePnpmLockfile(wsDir, {
      importers: {
        'apps/docs': { dependencies: { ...stubs.linkedPackages, '@acme/ui-kit': kitDir } },
        'packages/ui-kit': { dependencies: stubs.linkedPackages },
      },
    });

    const { state } = await buildInMemory(docsDir, { mode: 'production' });
    const demoDoc = state.fs.get('public/@mosetta/docs@0.0.11/demo/doc.md');
    expect(demoDoc).toContain('# Docs Demo');
    expect(demoDoc).toContain('[Badge](../../../@acme/ui-kit@0.5.0/badge/doc.md)');

    const index = new DocIndex();
    const mA = { kind: 'tile', owner: '@mosetta/docs', slug: 'demo', name: 'demo', address: '@mosetta/docs/demo', title: 'Demo', summary: '', body: '', line: 1, sections: [], files: [], problems: [] };
    const mB = { kind: 'tile', owner: '@acme/ui-kit', slug: 'badge', name: 'badge', address: '@acme/ui-kit/badge', title: 'Badge', summary: '', body: '', line: 1, sections: [], files: [], problems: [] };
    index.add(mA).add(mB);
    const hrefFor = tileDocHref(index, (m) => `${m.owner}@1.0.0/${m.slug}/doc.md`);
    expect(hrefFor(mA)('@acme/ui-kit/badge')).toBe('../../../@acme/ui-kit@1.0.0/badge/doc.md');

    const { UnitExpander, prefabReference } = await importContentUnits();
    const prefabRef = prefabReference('@acme/ui-kit', 'heroBanner');
    expect(prefabRef).toBe('@acme/ui-kit@live/heroBanner/prefab');

    const expanded = await UnitExpander.expand(
      { id: 'page', reference: '@mosetta/docs@0.0.11/demo', children: [{ id: 'p1', reference: prefabRef, children: [] }] },
      async () => ({ rev: 1, root: { id: 'pf-wrap', reference: '@acme/ui-kit@0.5.0/badge', children: [{ id: 'u-root', reference: '@acme/ui-kit@0.5.0/badge', children: [] }] } }),
    );
    expect(expanded.doc.children[0].reference).toBe('@acme/ui-kit@0.5.0/badge');

    const { overlayOf, overridesOf, parsePreviewOverride, withOverrides } = await importServerPreviewOverride();
    const parsed = parsePreviewOverride('@acme/ui-kit:pr-5-v1');
    const overlay = overlayOf(parsed, '@acme/ui-kit', 'pr-5-v1', {
      public: [{ id: '@acme/ui-kit@0.5.1/badge/component', dependencies: [] }],
      private: [],
    });
    const overridden = withOverrides(expanded.doc, overridesOf([overlay]));
    expect(overridden.children[0].reference).toBe('@acme/ui-kit@0.5.1/badge');

    const docsCheck = await runNodeBin(path.join(MOSETTA_ROOT, 'tools', 'docs', 'docs.mjs'), ['check'], { cwd: MOSETTA_ROOT });
    expect(docsCheck.status, docsCheck.stderr || docsCheck.stdout).toBe(0);
    expect(docsCheck.stdout).toContain('0 problem(s)');
  }, COLD_BUILD_TIMEOUT);

  it('T3-13 nested tiles (forms/button) x versionAlignment x deps/<spec>@<ver> subpath x closureLinker + createResolver', async () => {
    const { alignPage } = await importServerVersionAlignment();
    const { linkIdsOf } = await importServerClosureLinker();
    const { createResolver } = await importRuntimeResolver();

    const diOld = coreNaming.formatDepId('@mosetta/di', '0.0.40');
    const diNew = coreNaming.formatDepId('@mosetta/di', '0.0.44');
    const jsxDep = coreNaming.formatDepId('react/jsx-runtime', '19.2.0');
    const editorOld = coreNaming.formatTileId({ pkg: '@mosetta/editor', version: '0.0.95', tile: 'shell', facet: 'component' });
    const editorNew = coreNaming.formatTileId({ pkg: '@mosetta/editor', version: '0.0.96', tile: 'shell', facet: 'component' });
    const editorDist = coreNaming.formatDistributionId('@mosetta/editor', '0.0.96');
    const btnId = coreNaming.formatTileId({ pkg: '@acme/forms', version: '1.0.0', tile: 'forms/button', facet: 'component' });

    const catalog = {
      [editorDist]: { id: editorDist, internal: true, reference: { type: 'distribution', namespace: '@mosetta/editor', name: '__palette__', version: '0.0.96' } },
      [editorOld]: { id: editorOld, dependencies: [diOld] },
      [editorNew]: { id: editorNew, dependencies: [diNew] },
      [btnId]: { id: btnId, dependencies: [diOld, jsxDep] },
    };

    const aligned = alignPage(
      { id: 'root', ssr: true, reference: editorOld, children: [{ id: 'b1', reference: btnId, children: [] }] },
      catalog,
    );
    expect(aligned.doc.reference).toBe(editorNew);
    expect(aligned.catalog[btnId].dependencies).toContain(diNew);

    const linked = linkIdsOf({
      doc: aligned.doc,
      catalog: aligned.catalog,
      graph: { [editorNew]: [diNew], [btnId]: [diNew, jsxDep], [diNew]: [] },
    });
    expect(linked).toContain(btnId);
    expect(linked).toContain(diNew);
    expect(linked).not.toContain(jsxDep);

    const resolver = createResolver({ base: 'https://cdn.test/' });
    expect(resolver.resolveUrl(jsxDep)).toBe('https://cdn.test/deps/react@19.2.0/jsx-runtime.js');
  });

  it('T3-14 hybrid 3-form exports in one @scope/pkg x nested tiles x PageEditEngine x settings/check x McpCatalogToolset', async () => {
    const rootDir = tracker.makeTempDir('pnp-t3-14-');
    createPalettePackage(rootDir, {
      name: '@acme/hybrid-kit',
      version: '1.2.0',
      includeFrameworkStubs: true,
      includeLockfile: true,
      exports: {
        './forms/input': './tiles/forms/input/input.component.tsx',
        './forms/select': {
          'mosetta:component': './src/select/view.tsx',
          'mosetta:settings': './src/select/schema.ts',
        },
        './*': './tiles/*/index.component.tsx',
      },
      mosetta: { title: 'Hybrid Kit' },
      fileMap: {
        'tiles/forms/input/input.component.tsx': componentSource('HybridInput'),
        'tiles/forms/input/input.settings.ts': settingsSource('placeholder'),
        'src/select/view.tsx': componentSource('HybridSelect'),
        'src/select/schema.ts': settingsSource('options'),
        'tiles/badge/index.component.tsx': componentSource('HybridBadge'),
      },
    });

    const { state } = await buildInMemory(rootDir, { mode: 'production' });
    const pubCatalog = readThreeTierCatalogFromMemFs(state.fs, 'public');
    const ids = new Set(pubCatalog.map((d) => d.id));
    expect(ids.has('@acme/hybrid-kit@1.2.0/forms/input/component')).toBe(true);
    expect(ids.has('@acme/hybrid-kit@1.2.0/forms/select/component')).toBe(true);
    expect(ids.has('@acme/hybrid-kit@1.2.0/badge/component')).toBe(true);

    const { PageEditEngine } = await importContentPageEdits();
    const edited = PageEditEngine.applyEdits(
      { id: 'page', pattern: '/', reference: '@acme/hybrid-kit@1.2.0/badge', children: [] },
      [{ op: 'insert', parent: 'page', block: { id: 'i1', reference: '@acme/hybrid-kit@1.2.0/forms/input', settings: { unknownProp: 1 } } }],
    );
    expect(edited.page.children[0].reference).toBe('@acme/hybrid-kit@1.2.0/forms/input');

    const { blockSchemas, treeSettingsIssues } = await importSettingsCheck();
    const schemaOf = blockSchemas([
      {
        id: '@acme/hybrid-kit@1.2.0/forms/input',
        reference: { namespace: '@acme/hybrid-kit', name: 'forms/input', type: 'component', version: '1.2.0' },
        settings: { type: 'object', properties: { placeholder: { type: 'string' } }, required: ['placeholder'], additionalProperties: false },
      },
    ]);
    const issues = treeSettingsIssues(edited.page, schemaOf);
    expect(issues.length).toBeGreaterThan(0);

    const { McpCatalogToolset } = await importMcp();
    const catTools = new McpCatalogToolset({
      caller: { id: 'u_1', via: 'github', login: 'alice' },
      componentsOf: async () => [
        {
          id: '@acme/hybrid-kit@1.2.0/forms/input/component',
          reference: { namespace: '@acme/hybrid-kit', name: 'forms/input', type: 'component', version: '1.2.0' },
          assets: [],
          dependencies: [],
          hasEditor: false,
        },
      ],
      schemasOf: async () => schemaOf,
    }).tools();
    const describeBlock = catTools.find((t) => t.name === 'describe_block');
    const described = await describeBlock.call({ site: 'shop', reference: '@acme/hybrid-kit/forms/input' });
    expect(described.reference).toBe('@acme/hybrid-kit@1.2.0/forms/input/component');
  }, COLD_BUILD_TIMEOUT);

  it('T3-15 ProjectScaffold + TileScaffold x mosetta link x mosetta doctor --offline x mosetta build x TelemetrySchemaCatalog', async () => {
    const baseDir = tracker.makeTempDir('pnp-t3-15-');
    const outDir = tracker.makeTempDir('pnp-t3-15-out-');
    const cfgDir = tracker.makeTempDir('pnp-t3-15-cfg-');
    const projectDir = path.join(baseDir, 'tele-app');
    const origin = 'https://platform.example.test';
    const token = makeProgramJwt({ issuer: origin });

    const { ProjectScaffold, ScaffoldWriter, TileScaffold } = await importScaffold();
    const writer = new ScaffoldWriter();
    const projFiles = new ProjectScaffold().generate({ name: '@acme/tele-app', template: 'starter', version: '0.1.0' });
    writer.write(projectDir, projFiles, { overwrite: false });

    const tileFiles = new TileScaffold().generate({ name: 'checkout', ui: true, server: true });
    writer.write(projectDir, tileFiles, { overwrite: false });

    const pkg = readJson(path.join(projectDir, 'package.json'));
    pkg.exports['./checkout'] = './tiles/checkout/checkout.component.tsx';
    const stubs = createMinimalFrameworkStubs(projectDir);
    pkg.dependencies = { ...stubs.dependencyVersions };
    fs.writeFileSync(path.join(projectDir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
    writePnpmLockfile(projectDir, { dependencies: stubs.linkedPackages });

    const env = isolatedCliEnv({
      MOSETTA_CONFIG_DIR: cfgDir,
      MOSETTA_TOKEN: token,
      MOSETTA_AUTH_ORIGINS: origin,
    });
    const linkRes = await runMosettaCli(
      ['link', '--root', projectDir, '--cabinet', origin, '--api', origin, '--project', 'tele-app'],
      { cwd: projectDir, env },
    );
    expect(linkRes.status, linkRes.stderr || linkRes.stdout).toBe(0);

    const buildRes = await buildPaletteViaCli({ rootDir: projectDir, outDir, env });
    expect(buildRes.status, buildRes.stderr || buildRes.stdout).toBe(0);
    expect(fs.existsSync(path.join(outDir, 'public', '@acme', 'tele-app@0.1.0', 'checkout', 'checkout.component.js'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'private', '@acme', 'tele-app@0.1.0', 'checkout', 'checkout.server.mjs'))).toBe(true);

    // Mirror built dist into rootDir/dist for doctor build check
    fs.cpSync(outDir, path.join(projectDir, 'dist'), { recursive: true });
    const docRes = await runMosettaCli(['doctor', '--root', projectDir, '--offline', '--json'], { cwd: projectDir, env });
    expect(docRes.status, docRes.stderr || docRes.stdout).toBe(0);
    const report = lastJsonLine(docRes.stdout);
    expect(report.ok).toBe(true);

    const { TelemetrySchemaCatalog } = await importTelemetrySchema();
    const pubCatalog = readPublicModulesManifest(outDir);
    const compDescs = pubCatalog.filter((d) => d.reference?.namespace === '@acme/tele-app' && d.reference?.type === 'component');
    const teleCat = TelemetrySchemaCatalog.build('proj_tele', compDescs.map((d) => ({
      reference: d.reference,
      paletteTelemetryEvents: [],
      telemetryEvents: [{ name: 'tile.viewed', stage: 'client', description: 'Viewed', fields: {} }],
    })));
    expect(teleCat.groups.some((g) => g.brand === '@acme/tele-app')).toBe(true);
    expect(LEGACY_NS_RE.test(JSON.stringify(teleCat))).toBe(false);
  }, COLD_BUILD_TIMEOUT);

  it('T3-16 @mosetta/browser-forge (lockfile + PaletteTypeChecker) x Form 2 outside tiles/ x ArtifactCache x released library skip', async () => {
    const { MutableMemoryFileSystem, PaletteTypeChecker, lockMatchesPackageJson, resolvePnpmLockV9 } = await importBrowserForge();
    const forgePkgJson = JSON.stringify({
      name: '@acme/forge-kit',
      version: '1.0.0',
      dependencies: { '@acme/frozen-lib': '1.0.0' },
      exports: { './card': { 'mosetta:component': './src/blocks/card.tsx' } },
      mosetta: { title: 'Forge Kit' },
    });

    const lockRes = await resolvePnpmLockV9({
      packageJson: forgePkgJson,
      fetchMetadata: async (pkgName) => (
        pkgName === '@acme/frozen-lib'
          ? {
              name: '@acme/frozen-lib',
              versions: {
                '1.0.0': { version: '1.0.0', dist: { tarball: 'https://reg.test/@acme/frozen-lib/-/frozen-lib-1.0.0.tgz', integrity: 'sha512-stub' } },
              },
            }
          : null
      ),
    });
    expect(lockRes.ok).toBe(true);
    expect(lockMatchesPackageJson(forgePkgJson, lockRes.lockYaml)).toBe(true);

    const mfs = new MutableMemoryFileSystem();
    copyTsLibsIntoMemoryFs(mfs);
    mfs.writeText('/palette/package.json', forgePkgJson);
    mfs.writeText('/palette/src/blocks/card.tsx', 'export const cardTitle: string = "Ready";\n');
    const checker = new PaletteTypeChecker({
      ts,
      fs: mfs,
      root: '/palette',
      libDir: '/ts-lib',
      typesDir: '/palette/node_modules/@types',
      resolver: { resolve: () => null },
    });
    try {
      const res = checker.check();
      expect(res.ok).toBe(true);
      expect(res.fileCount).toBeGreaterThanOrEqual(1);
    } finally {
      checker.dispose();
    }

    const wsDir = tracker.makeTempDir('pnp-t3-16-');
    const libDir = path.join(wsDir, 'packages', 'frozen-lib');
    const appDir = path.join(wsDir, 'apps', 'forge-kit');
    const stubs = createMinimalFrameworkStubs(wsDir);

    createPalettePackage(libDir, {
      name: '@acme/frozen-lib',
      version: '1.0.0',
      dependencies: stubs.dependencyVersions,
      exports: { './badge': './tiles/badge/badge.component.tsx' },
      mosetta: { title: 'Frozen Lib' },
      fileMap: { 'tiles/badge/badge.component.tsx': componentSource('FrozenBadge') },
    });

    createPalettePackage(appDir, {
      name: '@acme/forge-kit',
      version: '1.0.0',
      dependencies: { ...stubs.dependencyVersions, '@acme/frozen-lib': 'workspace:*' },
      exports: { './card': { 'mosetta:component': './src/blocks/card.tsx' } },
      mosetta: { title: 'Forge Kit' },
      fileMap: { 'src/blocks/card.tsx': componentSource('ForgeCard') },
    });

    writePnpmLockfile(wsDir, {
      importers: {
        'apps/forge-kit': { dependencies: { ...stubs.linkedPackages, '@acme/frozen-lib': libDir } },
        'packages/frozen-lib': { dependencies: stubs.linkedPackages },
      },
    });

    const api = await importBuildApi();
    const cache = new api.ArtifactCache(new api.NodeFileSystem());
    const released = new Set(['@acme/frozen-lib@1.0.0/__palette__/distribution', '@acme/frozen-lib@1.0.0']);

    const first = await buildInMemory(appDir, { mode: 'production', cache, released });
    const second = await buildInMemory(appDir, { mode: 'production', cache, released });

    expect(first.state.fs.get('public/index.json')).toBe(second.state.fs.get('public/index.json'));
    expect(first.state.fs.get('public/@acme/forge-kit@1.0.0/manifest.json'))
      .toBe(second.state.fs.get('public/@acme/forge-kit@1.0.0/manifest.json'));
    expect(second.state.fs.get('public/@acme/forge-kit@1.0.0/card/card.component.js')).toBeTruthy();
    expect(second.state.fs.get('public/@acme/frozen-lib@1.0.0/badge/badge.component.js')).toBeUndefined();
  }, COLD_BUILD_TIMEOUT);
});

describe('Tier 4: Real-world application scenarios across full package-native lifecycle', () => {
  it('S4-01 Multi-palette storefront build & SSR/client boot (F2, F3, F4, F5, F6)', async () => {
    const wsDir = tracker.makeTempDir('pnp-s4-01-');
    const outDir = tracker.makeTempDir('pnp-s4-01-out-');
    const uiKitDir = path.join(wsDir, 'packages', 'ui-kit');
    const storeDir = path.join(wsDir, 'apps', 'storefront');
    const stubs = createMinimalFrameworkStubs(wsDir);

    createPalettePackage(uiKitDir, {
      name: '@acme/ui-kit',
      version: '1.2.0',
      dependencies: stubs.dependencyVersions,
      exports: {
        './button': {
          'mosetta:component': './src/btn/view.tsx',
          'mosetta:styles': './src/btn/btn.css',
          default: './src/btn/view.tsx',
        },
        './forms/button': './tiles/forms/button.component.tsx',
        './*': './tiles/*/index.component.tsx',
      },
      mosetta: { title: 'Acme UI Kit', base: true },
      fileMap: {
        'src/btn/view.tsx': componentSource('UiButton', { cssImport: './btn.css', useJsx: false }),
        'src/btn/btn.css': stylesSource('.ui-btn', 'rgb(11, 22, 33)'),
        'tiles/forms/button.component.tsx': componentSource('FormButton', { useJsx: false }),
        'tiles/badge/index.component.tsx': componentSource('WildBadge', { useJsx: false }),
      },
    });

    const pageDoc = {
      id: 'home',
      pattern: '/',
      title: 'Storefront Home',
      ssr: true,
      reference: '@acme/storefront@0.4.0/page',
      settings: {},
      children: [
        { id: 'c1', reference: '@acme/ui-kit@1.2.0/forms/button', settings: {}, children: [] },
        { id: 'c2', reference: '@acme/ui-kit@1.2.0/badge', settings: {}, children: [] },
      ],
    };

    createPalettePackage(storeDir, {
      name: '@acme/storefront',
      version: '0.4.0',
      dependencies: { ...stubs.dependencyVersions, '@acme/ui-kit': 'workspace:*' },
      exports: { './page': './tiles/page/page.component.tsx' },
      mosetta: { title: 'Acme Storefront' },
      fileMap: {
        'tiles/page/page.component.tsx': componentSource('StorePage', { cssImport: './page.styles.css', useJsx: false }),
        'tiles/page/page.script.tsx': scriptSource(),
        'tiles/page/page.styles.css': stylesSource('.store-page', 'rgb(44, 55, 66)'),
        'tiles/page/page.ssr.tsx': "import { defineSsrSide } from '@mosetta/react/ssr';\nexport default defineSsrSide({ render: () => '<div>SSR</div>' });\n",
        'pages/home/page.json': JSON.stringify({ live: 1 }, null, 2),
        'pages/home/versions/1.json': JSON.stringify(pageDoc, null, 2),
      },
    });

    writePnpmLockfile(wsDir, {
      importers: {
        'apps/storefront': { dependencies: { ...stubs.linkedPackages, '@acme/ui-kit': uiKitDir } },
        'packages/ui-kit': { dependencies: stubs.linkedPackages },
      },
    });

    const buildRes = await buildPaletteViaCli({ rootDir: storeDir, outDir });
    expect(buildRes.status, buildRes.stderr || buildRes.stdout).toBe(0);

    const emitted = listFilesRecursive(outDir);
    expect(emitted).toContain('public/@acme/ui-kit@1.2.0/button/button.component.js');
    expect(emitted).toContain('public/@acme/ui-kit@1.2.0/button/button.styles.css');
    expect(emitted).toContain('public/@acme/ui-kit@1.2.0/forms/button/button.component.js');
    expect(emitted).toContain('public/@acme/ui-kit@1.2.0/badge/badge.component.js');
    expect(emitted).toContain('public/@acme/storefront@0.4.0/page/page.component.js');
    expect(emitted).toContain('public/@acme/storefront@0.4.0/page/page.script.js');
    expect(emitted).toContain('public/@acme/storefront@0.4.0/page/loader.js');
    expect(emitted).toContain('public/@acme/storefront@0.4.0/page/page.styles.css');
    expect(emitted).toContain('private/@acme/storefront@0.4.0/page/page.ssr.mjs');

    const homeHtml = fs.readFileSync(path.join(outDir, 'public', 'home.html'), 'utf8');
    expect(homeHtml).toContain('id="pageContent"');
    expect(homeHtml).toContain('@acme/storefront@0.4.0/page/loader.js');
    expect(homeHtml).toContain('@acme/storefront@0.4.0/page/page.script.js');
    expect(homeHtml).toContain('@acme/storefront@0.4.0/page/page.styles.css');
    expect(homeHtml).not.toContain(`/${LEGACY_MODULES_DIR}/`);
    expect(LEGACY_NS_RE.test(homeHtml)).toBe(false);

    const { origin } = await startStaticDirServer(path.join(outDir, 'public'));
    const pubCatalog = readPublicModulesManifest(outDir);
    const { renderPage } = await importServerRender();
    const ssrShell = renderPage(pageDoc, { providerOrigin: origin, catalog: pubCatalog });
    expect(ssrShell).toContain(`${origin}/@acme/storefront@0.4.0/page/loader.js`);

    const dom = new JSDOM(ssrShell, { url: `${origin}/home.html`, pretendToBeVisual: true });
    const restore = swapGlobals(dom);
    try {
      const { installLoaderFromPage, start } = await importRuntimeBootstrap();
      const ctx = installLoaderFromPage();
      expect(ctx.base).toBe(`${origin}/`);

      // Evaluate emitted passive factories fetched from the local HTTP origin
      const moduleUrls = [
        `${origin}/deps/@mosetta/react@0.0.44/react@0.0.44.js`,
        `${origin}/deps/@mosetta/react@0.0.44/start.js`,
        `${origin}/@acme/storefront@0.4.0/page/page.component.js`,
        `${origin}/@acme/ui-kit@1.2.0/forms/button/button.component.js`,
        `${origin}/@acme/ui-kit@1.2.0/badge/badge.component.js`,
      ];
      for (const u of moduleUrls) {
        const res = await fetch(u);
        expect(res.status, `HTTP ${u}`).toBe(200);
        vm.runInThisContext(await res.text());
      }

      const started = await start();
      expect(started).toBeTruthy();
      expect(started.holder.getModule('@acme/storefront@0.4.0/page')?.module?.Component()).toBe('StorePage');
      expect(started.holder.getModule('@acme/ui-kit@1.2.0/forms/button')?.module?.Component()).toBe('FormButton');
      expect(started.holder.getModule('@acme/ui-kit@1.2.0/badge')?.module?.Component()).toBe('WildBadge');
    } finally {
      restore();
    }
  }, COLD_BUILD_TIMEOUT);

  it('S4-02 Zero-file CI publish pipeline (F2, F6, F8, F10, F13)', async () => {
    const host = await startRealApiHostServer({
      subdomain: 'ci-store',
      defaultBrand: '@acme/ci-store',
      releasedIds: ['@acme/ci-store@1.0.0/__palette__/distribution'],
      nextVersion: '1.0.1',
    });
    const rootDir = tracker.makeTempDir('pnp-s4-02-');
    const cfgDir = tracker.makeTempDir('pnp-s4-02-cfg-');
    const token = makeProgramJwt({ issuer: host.origin });

    createPalettePackage(rootDir, {
      name: '@acme/ci-store',
      version: '1.0.0',
      includeFrameworkStubs: true,
      includeLockfile: true,
      exports: { './hero': './tiles/hero/hero.component.tsx' },
      mosetta: { title: 'CI Store' },
      fileMap: { 'tiles/hero/hero.component.tsx': componentSource('CiStoreHero') },
    });
    const pkgBefore = fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8');

    // 1. Draft push purely via CLI flags (no .mosetta/publish.json)
    const draftRes = await runMosettaCli(
      [
        'push',
        '--root',
        rootDir,
        '--draft',
        '--channel',
        'pr-77',
        '--source',
        'github-pr',
        '--no-typecheck',
        '--json',
        '--cabinet',
        host.origin,
        '--api',
        host.origin,
        '--target-path',
        'palettes/@acme/ci-store',
        '--project',
        host.project.namespace,
        '--palette-id',
        'pal_ci_host',
        '--auth-origin',
        host.origin,
      ],
      {
        cwd: rootDir,
        env: isolatedCliEnv({
          CI: 'true',
          MOSETTA_CONFIG_DIR: cfgDir,
          MOSETTA_TOKEN: token,
        }),
      },
    );
    expect(draftRes.status, draftRes.stderr || draftRes.stdout).toBe(0);
    const draftJson = lastJsonLine(draftRes.stdout);
    expect(draftJson.override).toBe('@acme/ci-store:pr-77-v1');
    expect(draftJson.version).toBe('1.0.1');

    // Verify percent-encoded %40acme%2Fci-store parity on serveApi directly
    const pctReleased = await fetch(`${host.origin}/v1/palettes/%40acme%2Fci-store/released`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(pctReleased.status).toBe(200);
    expect((await pctReleased.json()).brand).toBe('@acme/ci-store');

    // 2. Release push purely via MOSETTA_* env vars (zero CLI target flags, zero files)
    const pushRes = await runMosettaCli(
      ['push', '--root', rootDir, '--no-typecheck', '--json'],
      {
        cwd: rootDir,
        env: isolatedCliEnv({
          CI: 'true',
          MOSETTA_CONFIG_DIR: cfgDir,
          MOSETTA_CABINET: host.origin,
          MOSETTA_API: host.origin,
          MOSETTA_TARGET: 'palettes/@acme/ci-store',
          MOSETTA_PROJECT: host.project.namespace,
          MOSETTA_PALETTE_ID: 'pal_ci_host',
          MOSETTA_AUTH_ORIGINS: host.origin,
          MOSETTA_TOKEN: token,
        }),
      },
    );
    expect(pushRes.status, pushRes.stderr || pushRes.stdout).toBe(0);

    const pushCall = host.requests.find((r) => r.pathname === '/v1/code/palettes/@acme/ci-store/push');
    expect(pushCall).toBeTruthy();
    expect(pushCall?.headers.authorization).toBe(`Bearer ${token}`);
    expect(pushCall?.headers['x-mosetta-project']).toBe(host.project.namespace);
    expect(pushCall?.headers['x-mosetta-palette-id']).toBe('pal_ci_host');

    expect(fs.existsSync(path.join(rootDir, '.mosetta', 'publish.json'))).toBe(false);
    expect(fs.existsSync(path.join(rootDir, LEGACY_MANIFEST_NAME))).toBe(false);
    expect(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')).toBe(pkgBefore);
  }, COLD_BUILD_TIMEOUT);

  it('S4-03 Local dev workbench with devDependencies & excludeLibraries (F2, F3, F4, F5, F9)', async () => {
    const wsDir = tracker.makeTempDir('pnp-s4-03-');
    const prodKitDir = path.join(wsDir, 'packages', 'prod-kit');
    const devKitDir = path.join(wsDir, 'packages', 'dev-kit');
    const excludedKitDir = path.join(wsDir, 'packages', 'excluded-kit');
    const helperDir = path.join(wsDir, 'vendor', 'plain-helper');
    const appDir = path.join(wsDir, 'apps', 'workbench-app');
    const stubs = createMinimalFrameworkStubs(wsDir);

    writeFiles(helperDir, {
      'package.json': JSON.stringify({
        name: 'plain-helper',
        version: '2.1.0',
        type: 'module',
        exports: { '.': './index.js', './fmt': './fmt.js' },
      }, null, 2),
      'index.js': 'export const tag = () => "plain-root";\n',
      'fmt.js': 'export const fmt = (v) => `[${v}]`;\n',
    });

    createPalettePackage(prodKitDir, {
      name: '@acme/prod-kit',
      version: '1.0.0',
      dependencies: stubs.dependencyVersions,
      exports: { './card': './tiles/card/card.component.tsx' },
      mosetta: { title: 'Prod Kit' },
      fileMap: { 'tiles/card/card.component.tsx': componentSource('ProdCard') },
    });

    createPalettePackage(devKitDir, {
      name: '@acme/dev-kit',
      version: '0.2.0',
      dependencies: stubs.dependencyVersions,
      exports: { './inspector': './tiles/inspector/inspector.component.tsx' },
      mosetta: { title: 'Dev Kit' },
      fileMap: { 'tiles/inspector/inspector.component.tsx': componentSource('DevInspector') },
    });

    createPalettePackage(excludedKitDir, {
      name: '@acme/excluded-kit',
      version: '1.0.0',
      dependencies: stubs.dependencyVersions,
      exports: { '.': './src/index.ts', './secret': './tiles/secret/secret.component.tsx' },
      mosetta: { title: 'Excluded Kit' },
      fileMap: {
        'src/index.ts': 'export const utilNote = () => "utility-kept";\n',
        'tiles/secret/secret.component.tsx': componentSource('ExcludedSecret'),
      },
    });

    createPalettePackage(appDir, {
      name: '@acme/workbench-app',
      version: '0.1.0',
      dependencies: {
        ...stubs.dependencyVersions,
        '@acme/prod-kit': 'workspace:*',
        '@acme/excluded-kit': 'workspace:*',
        'plain-helper': '^2.1.0',
      },
      devDependencies: { '@acme/dev-kit': 'workspace:*' },
      exports: { './home': './tiles/home/home.component.tsx' },
      mosetta: { title: 'WB App', excludeLibraries: ['@acme/excluded-kit'] },
      fileMap: {
        'tiles/home/home.component.tsx': componentSource('WbHome', {
          depImport: "import { tag } from 'plain-helper';\nimport { fmt } from 'plain-helper/fmt';\nimport { utilNote } from '@acme/excluded-kit';",
          depExpr: '[tag(), fmt("wb"), utilNote()]',
          useJsx: false,
        }),
      },
    });

    writePnpmLockfile(wsDir, {
      importers: {
        'apps/workbench-app': {
          dependencies: {
            ...stubs.linkedPackages,
            '@acme/prod-kit': prodKitDir,
            '@acme/excluded-kit': excludedKitDir,
            'plain-helper': helperDir,
          },
          devDependencies: { '@acme/dev-kit': devKitDir },
        },
        'packages/prod-kit': { dependencies: stubs.linkedPackages },
        'packages/dev-kit': { dependencies: stubs.linkedPackages },
        'packages/excluded-kit': { dependencies: stubs.linkedPackages },
      },
    });

    const port = await freePort();
    expect(port).toBeGreaterThan(0);

    const child = spawn(
      process.execPath,
      [MOSETTA_BIN, 'dev', '--root', appDir, '--port', String(port), '--no-typecheck'],
      { cwd: appDir, env: isolatedCliEnv(), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let logs = '';
    child.stdout.on('data', (d) => {
      logs += d.toString();
    });
    child.stderr.on('data', (d) => {
      logs += d.toString();
    });

    closers.push(async () => {
      if (child.exitCode !== null || child.killed) return;
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (child.exitCode === null) child.kill('SIGKILL');
          resolve();
        }, 3_500);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    });

    const origin = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 30_000;
    let ready = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`mosetta dev exited early (${child.exitCode}):\n${logs}`);
      }
      try {
        const ping = await fetch(`${origin}/__mosetta_ping__`);
        if (ping.status === 204) {
          ready = true;
          break;
        }
      } catch {
        // Server still binding
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(ready, `dev server not ready:\n${logs}`).toBe(true);

    const homeRes = await fetch(`${origin}/@acme/workbench-app@0.1.0/home/home.component.js`);
    expect(homeRes.status).toBe(200);
    expect(await homeRes.text()).toContain('@acme/workbench-app@0.1.0/home/component');

    expect((await fetch(`${origin}/@acme/prod-kit@1.0.0/card/card.component.js`)).status).toBe(200);
    expect((await fetch(`${origin}/@acme/dev-kit@0.2.0/inspector/inspector.component.js`)).status).toBe(200);
    expect((await fetch(`${origin}/@acme/excluded-kit@1.0.0/secret/secret.component.js`)).status).toBe(404);
    expect((await fetch(`${origin}/deps/plain-helper@2.1.0/plain-helper@2.1.0.js`)).status).toBe(200);
    expect((await fetch(`${origin}/deps/plain-helper@2.1.0/fmt.js`)).status).toBe(200);

    const catalogRes = await fetch(`${origin}/index.json`);
    expect(catalogRes.status).toBe(200);
    const catalogText = await catalogRes.text();
    const index = JSON.parse(catalogText);
    expect(index.palettes['@acme/dev-kit']?.versions).toContain('0.2.0');
    expect(index.palettes['@acme/excluded-kit']).toBeUndefined();
    expect(LEGACY_NS_RE.test(catalogText)).toBe(false);
    const devKitManifest = await (await fetch(`${origin}/@acme/dev-kit@0.2.0/manifest.json`)).json();
    expect(devKitManifest.entities.some((d) => d.id === '@acme/dev-kit@0.2.0/inspector/component')).toBe(true);
  }, COLD_BUILD_TIMEOUT);

  it('S4-04 Scaffold-to-build lifecycle (F3, F4, F8, F9, F12)', async () => {
    const baseDir = tracker.makeTempDir('pnp-s4-04-');
    const outDir = tracker.makeTempDir('pnp-s4-04-out-');
    const cfgDir = tracker.makeTempDir('pnp-s4-04-cfg-');

    const createRes = await runCreateMosettaCli(['my-shop', '--template', 'starter', '--yes'], { cwd: baseDir });
    expect(createRes.status, createRes.stderr || createRes.stdout).toBe(0);

    const projectDir = path.join(baseDir, 'my-shop');
    expect(fs.existsSync(path.join(projectDir, LEGACY_MANIFEST_NAME))).toBe(false);
    const gitignore = fs.readFileSync(path.join(projectDir, '.gitignore'), 'utf8');
    expect(gitignore).toMatch(/^\.mosetta\/?$/m);

    const addRes = await runMosettaCli(['add', 'tile', 'checkout', '--server', '--root', projectDir], { cwd: projectDir });
    expect(addRes.status, addRes.stderr || addRes.stdout).toBe(0);

    const pkg = readJson(path.join(projectDir, 'package.json'));
    assertCleanPackageManifest(pkg, 'S4-04 scaffolded project');

    const stubs = createMinimalFrameworkStubs(projectDir);
    pkg.dependencies = { ...stubs.dependencyVersions };
    fs.writeFileSync(path.join(projectDir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
    writePnpmLockfile(projectDir, { dependencies: stubs.linkedPackages });
    fs.mkdirSync(path.join(projectDir, '.git'), { recursive: true });

    const docRes = await runMosettaCli(
      ['doctor', '--root', projectDir, '--offline', '--json'],
      { cwd: projectDir, env: isolatedCliEnv({ MOSETTA_CONFIG_DIR: cfgDir }) },
    );
    const docReport = lastJsonLine(docRes.stdout);
    const pkgCheck = docReport.checks?.find((c) => c.id === 'package');
    const gitCheck = docReport.checks?.find((c) => c.id === 'gitignore');
    expect(pkgCheck?.status).toBe('pass');
    expect(gitCheck?.status).toBe('pass');

    const buildRes = await buildPaletteViaCli({ rootDir: projectDir, outDir });
    expect(buildRes.status, buildRes.stderr || buildRes.stdout).toBe(0);

    const emitted = listFilesRecursive(outDir);
    expect(emitted).toContain(`public/${pkg.name}@${pkg.version}/checkout/checkout.component.js`);
    expect(emitted).toContain(`private/${pkg.name}@${pkg.version}/checkout/checkout.server.mjs`);
    expect(emitted.some((f) => f.includes(`/${LEGACY_MODULES_DIR}/`) || LEGACY_NS_RE.test(f))).toBe(false);

    const pubCatalog = readPublicModulesManifest(outDir);
    expect(pubCatalog.every((d) => !LEGACY_NS_RE.test(d.id))).toBe(true);
    for (const relFile of listFilesRecursive(projectDir)) {
      if (relFile.startsWith('.stubs/')) continue;
      expect(path.basename(relFile)).not.toBe(LEGACY_MANIFEST_NAME);
      if (relFile.endsWith('.json')) {
        const content = fs.readFileSync(path.join(projectDir, relFile), 'utf8');
        expect(LEGACY_NS_RE.test(content), relFile).toBe(false);
        if (/^pages\/[^/]+\/versions\/\d+\.json$/.test(relFile)) {
          for (const ref of collectBlueprintRefs(JSON.parse(content))) {
            expect(CANONICAL_REF_RE.test(ref), `${relFile}: ${ref}`).toBe(true);
          }
        }
      }
    }
  }, COLD_BUILD_TIMEOUT);

  it('S4-05 Scoped palette permissions, secrets & server actions (F2, F6, F7, F10, F11)', async () => {
    const rootDir = tracker.makeTempDir('pnp-s4-05-');
    const outDir = tracker.makeTempDir('pnp-s4-05-out-');

    createPalettePackage(rootDir, {
      name: '@acme/billing',
      version: '1.0.0',
      includeFrameworkStubs: true,
      includeLockfile: true,
      exports: {
        './checkout': './tiles/checkout/checkout.server.ts',
        './invoice': './tiles/invoice/invoice.server.ts',
      },
      mosetta: {
        title: 'Acme Billing',
        permissions: [
          { name: '@acme/billing.refund', title: 'Refund', about: 'Issue refund', target: 'resource' },
        ],
        service: { grant: ['@code', '@acme/billing/checkout'] },
      },
      fileMap: {
        'tiles/checkout/checkout.server.ts': serverSource('charge'),
        'tiles/invoice/invoice.server.ts': serverSource('sendInvoice'),
      },
    });

    const buildRes = await buildPaletteViaCli({ rootDir, outDir });
    expect(buildRes.status, buildRes.stderr || buildRes.stdout).toBe(0);

    const distPath = path.join(outDir, 'public', '@acme', 'billing@1.0.0', 'distribution.json');
    expect(fs.existsSync(distPath)).toBe(true);
    const distDesc = readJson(distPath);
    expect(distDesc.permissions?.[0]?.name).toBe('@acme/billing.refund');
    expect(distDesc.service?.grant).toEqual(['@code', '@acme/billing/checkout']);

    const privCatalog = readPrivateModulesManifest(outDir);
    expect(privCatalog.some((d) => d.id === '@acme/billing@1.0.0/checkout/server')).toBe(true);

    const { PermissionCatalogue } = await importContentPermissionCatalogue();
    const { AccessPolicy, COMMON_SCOPE, OPERATION_RE, RolePolicy } = await importIdentityPolicy();
    expect(OPERATION_RE.test('@acme/billing.refund')).toBe(true);
    const catalogue = PermissionCatalogue.fromDescriptors([distDesc]);
    expect(catalogue.get('@acme/billing.refund')?.title).toBe('Refund');

    const roles = new RolePolicy(
      'proj_bill',
      [{ projectId: 'proj_bill', id: 'refunder', title: 'Refunder', allowances: [{ permission: '@acme/billing.refund', scopeId: COMMON_SCOPE }], includes: [] }],
      [COMMON_SCOPE],
      [{ name: '@acme/billing.refund', target: 'resource' }],
    );
    const policy = new AccessPolicy('proj_bill', [COMMON_SCOPE]);
    const expanded = roles.expand([{ roleId: 'refunder' }]);
    expect(policy.can({ may: expanded }, '@acme/billing.refund', COMMON_SCOPE)).toBe(true);
    expect(policy.can({ may: expanded }, '@acme/billing.refund', 'other')).toBe(false);

    const { ServiceProtocolCodec } = await importServicesCodec();
    const { PublisherServiceInvocation } = await importServicesInvocation();
    const secretKey = ServiceProtocolCodec.brandSecretName('@acme/billing');
    const declinedKey = ServiceProtocolCodec.declinedSecretName('@acme/billing');
    expect(secretKey).toMatch(/^SERVICE_[A-Z0-9_]+$/);
    expect(declinedKey).toMatch(/^NO_SERVICE_[A-Z0-9_]+$/);
    expect(secretKey).not.toBe(ServiceProtocolCodec.brandSecretName('acme-billing'));

    const grant = ServiceProtocolCodec.grantOf(distDesc.service.grant);
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    const inv = new PublisherServiceInvocation(
      {
        consumerOrigin: 'https://consumer.test',
        consumerProjectId: 'proj_bill',
        publisherOrigin: 'https://pub.test',
        brand: '@acme/billing',
        version: '1.0.0',
        installation: 'ins_0123456789abcdef0123456789abcdef',
        grant,
        block: null,
      },
      {
        installations: { byId: async (id) => ({ id, status: 'active', consumer: 'https://consumer.test', brand: '@acme/billing', version: '1.0.0', grant }) },
        connection: async () => ({ brand: '@acme/billing', publisher: 'https://pub.test', installation: 'ins_0123456789abcdef0123456789abcdef', key: 'k', version: '1.0.0', grant, at: new Date().toISOString(), by: 'u_1' }),
        caller: async () => ({
          proof: { kind: 'delegated', personId: 'u_1', sessionId: 's_1', tokenId: 't_1', expiresAt: futureExp, via: ['service'] },
          person: { id: 'u_1', via: 'github', login: 'alice' },
          current: {
            kind: 'delegated',
            personId: 'u_1',
            sessionId: 's_1',
            tokenId: 't_1',
            projectId: 'proj_bill',
            scopeIds: ['*'],
            cacheable: true,
            expiresAtMs: futureExp * 1000,
            may: [{ projectId: 'proj_bill', permission: 'code.edit', scopeId: '*' }],
          },
        }),
        callback: async () => ({ fetch: async () => new Response('ok', { status: 200 }) }),
        code: async () => ({ projectId: 'proj_bill', api: 'https://api.test', palette: '@acme/billing' }),
      },
    );
    const checkoutRoute = '/api/server-action/@acme/billing@1.0.0/checkout/server/charge';
    const admitted = await inv.admit(
      new Request(`https://pub.test${checkoutRoute}`, { method: 'POST' }),
      async () => new Response('ok', { status: 200 }),
    );
    expect(admitted.status).toBe(200);
    await expect(
      inv.callback(
        new Request('https://consumer.test/api/server-action/@acme/billing@1.0.0/invoice/server/sendInvoice', { method: 'POST' }),
        { fetch: async () => new Response('denied') },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      inv.admit(
        new Request('https://pub.test/api/server-action/@other/billing@1.0.0/checkout/server/charge', { method: 'POST' }),
        async () => new Response('denied'),
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const { fullServerTileId, serverActionRoute } = await importServerActionCore();
    const { actionLineInstruction } = await importServerSiteComposition();
    const { asDescriptor, inwardHeaders, outward } = await importServerBoundaryHeaders();
    const fullId = fullServerTileId({ namespace: '@acme/billing', name: 'checkout', version: '1.0.0' });
    expect(serverActionRoute(fullId, 'charge')).toBe(checkoutRoute);
    const instr = actionLineInstruction(checkoutRoute, [], [], [], {
      entities: [],
      catalog: {},
      graph: {},
      privateTileHostOf: new Map([[fullId, 'host']]),
      privateCatalog: { [fullId]: { id: fullId, integrity: 'sha256-bill' } },
    });
    expect(instr.cacheId).toBe(`sa:${fullId}`);
    expect(asDescriptor({ id: fullId }).id).toBe(fullId);
    expect(inwardHeaders(new Headers({ 'x-mosetta-service-call': 'spoof', 'x-ok': '1' })).has('x-mosetta-service-call')).toBe(false);
    expect(outward(new Response('ok', { headers: { 'x-mosetta-matched-route': '/x' } })).headers.has('x-mosetta-matched-route')).toBe(false);

    const { MemorySecrets, ProjectSecrets, aesGcmSealer, secretScopeIssue } = await importServerSecrets();
    expect(secretScopeIssue('/@acme/billing/checkout')).toBeNull();
    const secrets = new ProjectSecrets(new MemorySecrets(), aesGcmSealer(async () => makeTestSealerKeyB64()));
    await secrets.set('proj_bill', { scope: '/', name: 'STRIPE_KEY', value: 'root-stripe', secret: true }, 'u_1');
    await secrets.set('proj_bill', { scope: '/@acme/billing', name: 'STRIPE_KEY', value: 'pkg-stripe', secret: true }, 'u_1');
    await secrets.set('proj_bill', { scope: '/@acme/billing/checkout', name: 'STRIPE_KEY', value: 'tile-stripe', secret: true }, 'u_1');
    expect(await secrets.resolve('proj_bill', '@acme/billing', 'checkout', 'STRIPE_KEY')).toBe('tile-stripe');
    expect(await secrets.resolve('proj_bill', '@acme/billing', 'invoice', 'STRIPE_KEY')).toBe('pkg-stripe');
  }, COLD_BUILD_TIMEOUT);

  it('S4-06 Documentation & @mosetta/docs end-to-end (F1, F4, F13, F14)', async () => {
    const docsBin = path.join(MOSETTA_ROOT, 'tools', 'docs', 'docs.mjs');
    const siteOut = tracker.makeTempDir('pnp-s4-06-site-');

    const checkRes = await runNodeBin(docsBin, ['check'], { cwd: MOSETTA_ROOT });
    expect(checkRes.status, checkRes.stderr || checkRes.stdout).toBe(0);
    expect(checkRes.stdout).toContain('0 problem(s)');

    const siteRes = await runNodeBin(docsBin, ['site', '--out', siteOut], { cwd: MOSETTA_ROOT });
    expect(siteRes.status, siteRes.stderr || siteRes.stdout).toBe(0);
    for (const f of ['mosetta.md', 'index.html']) {
      const content = fs.readFileSync(path.join(siteOut, f), 'utf8');
      expect(content).toContain('@mosetta/ui-kit-react');
      expect(content).toContain('@mosetta/blog-kit');
      expect(content).toContain('@mosetta/i18n-kit');
      expect(LEGACY_DOCS_SITE_RE.test(content), f).toBe(false);
      expect(LEGACY_MANIFEST_RE.test(content), f).toBe(false);
      expect(LEGACY_NS_RE.test(content), f).toBe(false);
    }

    const realDocsAppDir = path.join(MOSETTA_ROOT, 'apps', 'docs');
    expect(fs.existsSync(path.join(realDocsAppDir, LEGACY_MANIFEST_NAME))).toBe(false);
    const realDocsPkg = readJson(path.join(realDocsAppDir, 'package.json'));
    expect(realDocsPkg.name).toBe('@mosetta/docs');
    expect(realDocsPkg.exports).toBeTruthy();
    expect(realDocsPkg.mosetta).toBeTruthy();

    // Build synthetic @mosetta/docs + @mosetta/ui-kit-react workspace and verify doc.md + gatherDocs
    const wsDir = tracker.makeTempDir('pnp-s4-06-ws-');
    const uiDir = path.join(wsDir, 'packages', 'ui-kit-react');
    const docsDir = path.join(wsDir, 'apps', 'docs');
    const stubs = createMinimalFrameworkStubs(wsDir);
    const settingsStubDir = path.join(wsDir, '.stubs', '@mosetta', 'settings');
    writeFiles(settingsStubDir, {
      'package.json': JSON.stringify({
        name: '@mosetta/settings',
        version: '0.0.44',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }, null, 2),
      'src/index.ts': [
        'export const settingsOf = () => (schema: unknown) => schema;',
        'export const settingsJsonSchema = (s: { properties?: Record<string, unknown>; fields?: Record<string, unknown> }) => ({',
        '  type: "object",',
        '  properties: s.properties ?? s.fields ?? {},',
        '});',
        '',
      ].join('\n'),
    });

    createPalettePackage(uiDir, {
      name: '@mosetta/ui-kit-react',
      version: '0.1.0',
      dependencies: stubs.dependencyVersions,
      exports: { './card': './tiles/card/card.component.tsx' },
      mosetta: { title: 'UI Kit React' },
      fileMap: {
        'tiles/card/card.component.tsx': componentSource('UiCard', {
          docComment: '/**\n * @doc Card Tile\n *\n * Reusable card container.\n */',
        }),
      },
    });

    createPalettePackage(docsDir, {
      name: '@mosetta/docs',
      version: realDocsPkg.version ?? '0.0.11',
      privateFlag: true,
      dependencies: { ...stubs.dependencyVersions, '@mosetta/settings': '^0.0.44', '@mosetta/ui-kit-react': 'workspace:*' },
      exports: { './demoMosaic': './tiles/demoMosaic/demoMosaic.component.tsx' },
      mosetta: { title: 'Mosetta Docs' },
      fileMap: {
        'tiles/demoMosaic/demoMosaic.component.tsx': componentSource('DemoMosaic', {
          docComment: '/**\n * @doc Demo Mosaic\n *\n * Renders {@link @mosetta/ui-kit-react/card|Card}.\n */',
        }),
        'tiles/demoMosaic/demoMosaic.settings.ts': [
          "import { settingsOf } from '@mosetta/settings';",
          'export const settings = settingsOf()({',
          '  type: "object",',
          '  properties: {',
          '    caption: { type: "string", description: "Mosaic caption" },',
          '  },',
          '});',
          'export default settings;',
          '',
        ].join('\n'),
      },
    });

    writePnpmLockfile(wsDir, {
      importers: {
        'apps/docs': { dependencies: { ...stubs.linkedPackages, '@mosetta/settings': settingsStubDir, '@mosetta/ui-kit-react': uiDir } },
        'packages/ui-kit-react': { dependencies: stubs.linkedPackages },
      },
    });

    const { evaluateModule } = await importCliEvaluate();
    const { state } = await buildInMemory(docsDir, { mode: 'production', evaluate: evaluateModule });
    const paletteDoc = state.fs.get(`public/@mosetta/docs@${realDocsPkg.version ?? '0.0.11'}/doc.md`);
    const tileDoc = state.fs.get(`public/@mosetta/docs@${realDocsPkg.version ?? '0.0.11'}/demoMosaic/doc.md`);
    expect(paletteDoc).toContain('# Mosetta Docs');
    expect(tileDoc).toContain('# Demo Mosaic');
    expect(tileDoc).toContain('caption');
    expect(tileDoc).toContain('[Card](../../ui-kit-react@0.1.0/card/doc.md)');

    const { gatherDocs, knownTilesOf } = await importToolsDocsGather();
    const known = knownTilesOf(wsDir);
    expect(known.has('@mosetta/docs/demoMosaic')).toBe(true);
    expect(known.has('@mosetta/ui-kit-react/card')).toBe(true);
    const gathered = gatherDocs(wsDir);
    expect(gathered.knownTiles.has('@mosetta/docs/demoMosaic')).toBe(true);
    expect(LEGACY_DOCS_SITE_RE.test(JSON.stringify(gathered.documented))).toBe(false);
    expect(LEGACY_NS_RE.test(JSON.stringify(gathered.documented))).toBe(false);
  }, COLD_BUILD_TIMEOUT);

  it('S4-07 Multi-version coexistence, draft override & CSS isolation (F2, F4, F5, F6, F7)', async () => {
    const wsDir = tracker.makeTempDir('pnp-s4-07-');
    const v1Dir = path.join(wsDir, 'v1');
    const v2Dir = path.join(wsDir, 'v2');
    const vDraftDir = path.join(wsDir, 'v201');

    const buildKit = async (dir, version, color, marker) => {
      createPalettePackage(dir, {
        name: '@acme/ui',
        version,
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: { './card': './tiles/card/card.component.tsx' },
        mosetta: { title: `Acme UI ${version}` },
        fileMap: {
          'tiles/card/card.component.tsx': componentSource(marker, { cssImport: './card.styles.css', useJsx: false }),
          'tiles/card/card.styles.css': stylesSource('.card-box', color),
        },
      });
      return buildInMemory(dir, { mode: 'production' });
    };

    const [b1, b2, bDraft] = await Promise.all([
      buildKit(v1Dir, '1.0.0', 'rgb(10, 0, 0)', 'CardV1'),
      buildKit(v2Dir, '2.0.0', 'rgb(0, 20, 0)', 'CardV2'),
      buildKit(vDraftDir, '2.0.1', 'rgb(0, 0, 30)', 'CardDraft201'),
    ]);

    const v1Class = tileScopeClass('@acme/ui@1.0.0/card');
    const v2Class = tileScopeClass('@acme/ui@2.0.0/card');
    expect(v1Class).not.toBe(v2Class);

    const v1Css = b1.state.fs.get('public/@acme/ui@1.0.0/card/card.styles.css');
    const v2Css = b2.state.fs.get('public/@acme/ui@2.0.0/card/card.styles.css');
    expect(v1Css).toContain(`.${v1Class} .card-box`);
    expect(v2Css).toContain(`.${v2Class} .card-box`);
    expect(v1Css).not.toContain('.@acme/');
    expect(v2Css).not.toContain('.@acme/');

    // Passive factory coexistence across 1.0.0 and 2.0.0
    const { createModuleLoader } = await importRuntimeLoader();
    const registry = {};
    const prevReg = globalThis.__mosetta__;
    globalThis.__mosetta__ = registry;
    try {
      vm.runInThisContext(b1.state.fs.get('public/@acme/ui@1.0.0/card/card.component.js'));
      vm.runInThisContext(b2.state.fs.get('public/@acme/ui@2.0.0/card/card.component.js'));
    } finally {
      if (prevReg === undefined) delete globalThis.__mosetta__;
      else globalThis.__mosetta__ = prevReg;
    }

    const loader = createModuleLoader({
      base: 'https://cdn.test/',
      registry,
      substitutions: new Map([
        ['react', { createElement: (t) => ({ type: t }) }],
        ['@mosetta/react', { defineComponentSide: (def) => def }],
      ]),
    });
    const mod1 = await loader.import('@acme/ui@1.0.0/card/component');
    const mod2 = await loader.import('@acme/ui@2.0.0/card/component');
    expect(mod1.default.Component()).toBe('CardV1');
    expect(mod2.default.Component()).toBe('CardV2');

    // Draft override + version alignment keeping @live prefab intact
    const { overlayOf, overridesOf, parsePreviewOverride, withOverrides } = await importServerPreviewOverride();
    const { alignPage } = await importServerVersionAlignment();
    const { UnitExpander, prefabReference } = await importContentUnits();

    const draftCatalog = readThreeTierCatalogFromMemFs(bDraft.state.fs, 'public');
    const parsedOverride = parsePreviewOverride('@acme/ui:pr-42-v1');
    const overlay = overlayOf(parsedOverride, '@acme/ui', 'pr-42-v1', {
      public: draftCatalog,
      private: [],
    });
    const leads = overridesOf([overlay]);

    const pageWithPrefab = {
      id: 'home',
      pattern: '/',
      reference: '@acme/ui@1.0.0/card',
      children: [
        { id: 'hero-prefab', reference: prefabReference('@acme/ui', 'hero-banner'), children: [] },
      ],
    };
    const aligned = alignPage(withOverrides(pageWithPrefab, leads), {});
    expect(aligned.doc.reference).toBe('@acme/ui@2.0.1/card');
    expect(aligned.doc.children[0].reference).toBe('@acme/ui@live/hero-banner/prefab');

    // Expand prefab and render in JSDOM to verify DOM scope class matches CSS scope class
    const expanded = await UnitExpander.expand(
      aligned.doc,
      async () => ({
        rev: 2,
        root: {
          id: 'pf-wrap',
          reference: '@acme/ui@2.0.0/card',
          settings: {},
          children: [{ id: 'pf-root', reference: '@acme/ui@2.0.0/card', settings: {}, children: [] }],
        },
      }),
    );
    expect(expanded.doc.children[0].reference).toBe('@acme/ui@2.0.0/card');

    const bundleTmp = tracker.makeTempDir('pnp-s4-07-dom-');
    const mountSource = [
      "import { createRoot } from 'react-dom/client';",
      "import { DefaultRootComponent, NODE_ID_ATTRIBUTE, tileScopeClass } from '@mosetta/react';",
      "import { MODULES_HOLDER_GLOBAL } from '@mosetta/runtime/client';",
      'export async function renderTree(treeDoc) {',
      '  (globalThis as Record<string, unknown>)[MODULES_HOLDER_GLOBAL] = {',
      '    getModule: (r: string) => ({ reference: r, module: { Component: () => <div className="card-box">{r}</div> } }),',
      '  };',
      '  const targetId = treeDoc.children[0].id;',
      '  const host = document.createElement("div");',
      '  document.body.appendChild(host);',
      '  const root = createRoot(host);',
      '  try {',
      '    root.render(<DefaultRootComponent moduleTreeNode={treeDoc} />);',
      '    for (let i = 0; i < 60; i += 1) {',
      '      if (host.querySelector(`[${NODE_ID_ATTRIBUTE}="${targetId}"]`)) break;',
      '      await new Promise((r) => setTimeout(r, 10));',
      '    }',
      '    const el = host.querySelector(`[${NODE_ID_ATTRIBUTE}="${targetId}"]`);',
      '    return { className: el?.getAttribute("class") ?? null, expected: tileScopeClass("@acme/ui@2.0.0/card") };',
      '  } finally {',
      '    root.unmount();',
      '    await new Promise((r) => setImmediate(r));',
      '    await new Promise((r) => setTimeout(r, 10));',
      '  }',
      '}',
    ].join('\n');

    const built = await esbuild.build({
      stdin: {
        contents: mountSource,
        resolveDir: path.join(MOSETTA_ROOT, 'packages', 'integration-tests', 'test'),
        loader: 'tsx',
      },
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      write: false,
      alias: REACT_ALIAS,
      tsconfigRaw: { compilerOptions: { experimentalDecorators: true, jsx: 'react-jsx' } },
    });
    const outMjs = path.join(bundleTmp, 'mount.mjs');
    fs.writeFileSync(outMjs, built.outputFiles[0].text, 'utf8');

    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://cdn.test/', pretendToBeVisual: true });
    const restore = swapGlobals(dom);
    try {
      const mod = await import(pathToFileURL(outMjs).href);
      const rendered = await mod.renderTree(expanded.doc);
      expect(rendered.className).toBe(rendered.expected);
      expect(rendered.className).toBe(v2Class);
    } finally {
      restore();
    }
  }, COLD_BUILD_TIMEOUT);
});
