import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as ts from 'typescript';
import { tileArtifactPath } from '@mosetta/runtime/naming';
import {
  MutableMemoryFileSystem,
  PaletteTypeChecker,
  lockMatchesPackageJson,
  parseLockPackages,
  resolvePnpmLockV9,
  verifyIntegrity,
} from '../../browser-forge/src/browser-forge.ts';
import { startDev } from '../../cli/src/dev.mjs';
import { builtDistribution } from '../../cli/src/builtDistribution.mjs';
import { manifestOf } from '../../build/src/release.mjs';
import { createMemoryBuildStore, createMemoryDevRuntime, startDevServer } from '../../dev-runtime/src/dev-runtime.ts';
import {
  CiScaffold,
  ProjectScaffold,
  ScaffoldConflictError,
  ScaffoldValidationError,
  ScaffoldWriter,
  TileScaffold,
  WorkbenchScaffold,
} from '../../scaffold/src/scaffold.ts';
import { DocIndex } from '../../build/src/docs.mjs';
import { gatherDocs, knownTilesOf } from '../../../tools/docs/gather.mjs';
import { markdownBlocks } from '../../../tools/docs/markdown.mjs';
import { docsSitePages } from '../../../tools/docs/sitePages.mjs';
import {
  classifyChanges as classifyMosettaChanges,
  renderComment as renderMosettaComment,
} from '../../../.github/scripts/prPreview.mjs';
import { applyMigrations } from '../../../deploy/vps/init/entrypoint.mjs';
import { seedSystemSiteContent } from '../../../deploy/vps/seed.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import { freePort } from './harness/freePort.mjs';
import {
  HOST_URL_RE,
  LEGACY_DOCS_SITE,
  LEGACY_MANIFEST_NAME,
  LEGACY_NS_RE,
  HAS_CLOUD,
  MOSETTA_CLOUD_ROOT,
  MOSETTA_ROOT,
  buildPaletteViaCli,
  componentSource,
  createMinimalFrameworkStubs,
  createPalettePackage,
  createTempTracker,
  importBuildApi,
  readJson,
  runCreateMosettaCli,
  runMosettaCli,
  runNodeBin,
  serverSource,
  stylesSource,
  writeFiles,
  writePnpmLockfile,
} from './helpers/packageNativePalettesHarness.mjs';
import { threeTierFiles } from './helpers/threeTierFixture.mjs';

const require = createRequire(import.meta.url);
const LEGACY_MANIFEST_RE = new RegExp(LEGACY_MANIFEST_NAME.replace('.', '\\.'));
const LEGACY_DOCS_SITE_RE = new RegExp(LEGACY_DOCS_SITE.replace('/', '\\/'));
const CANONICAL_REF_RE = /^(?:@[a-z0-9][a-z0-9-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,63}@(?:live|\d+\.\d+\.\d+)\/[a-zA-Z0-9/_-]+$/;
const FORBIDDEN_PALETTE_KEYS = ['brand', 'libraries', 'devLibraries', 'publish'];

const tracker = createTempTracker();
const shutdownCallbacks = [];

afterEach(async () => {
  while (shutdownCallbacks.length > 0) {
    const close = shutdownCallbacks.pop();
    if (close) await close();
  }
  tracker.cleanup();
});

async function buildInMemory(rootDir, { mode = 'production' } = {}) {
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
  });
  return { api, state };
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

function encodeHranaVal(value) {
  if (value === null || value === undefined) return { type: 'null' };
  if (typeof value === 'number') return { type: 'integer', value: String(value) };
  return { type: 'text', value: String(value) };
}

function makeHranaResponse(cols, rows) {
  return {
    results: [
      { type: 'ok', response: { type: 'execute', result: { cols: [], rows: [] } } },
      {
        type: 'ok',
        response: {
          type: 'execute',
          result: {
            cols: cols.map((name) => ({ name })),
            rows: rows.map((row) => row.map(encodeHranaVal)),
          },
        },
      },
      { type: 'ok', response: { type: 'close' } },
    ],
  };
}

function makeVpsSeedCatalogs() {
  const mkEntry = (id) => ({ id, key: tileArtifactPath(id), dependencies: [], integrity: 'sha256-test' });
  const editorTiles = [
    'page', 'hostFallback', 'workbench', 'workbenchHome', 'workbenchEditor',
    'pagesPanel', 'telemetryQueryBar', 'telemetryEvents', 'telemetryMetrics',
    'telemetryKpis', 'telemetryPipeline', 'telemetryCatalog', 'canvas',
    'treeView', 'previewBridge', 'pageModules', 'editorShell', 'editorList',
  ];
  const uiTiles = [
    'button', 'card', 'columns', 'dock', 'heading', 'image', 'item', 'link',
    'list', 'outlet', 'planned', 'quote', 'section', 'stack', 'table',
    'text', 'theme', 'themeSwitch', 'video',
  ];
  const blogTiles = ['categories', 'category', 'articleList', 'script'];
  const i18nTiles = ['languages'];
  const platformPublic = [
    ...editorTiles.map((t) => mkEntry(`@mosetta/editor@0.0.1/${t}/component`)),
    ...uiTiles.map((t) => mkEntry(`@mosetta/ui-kit-react@0.0.1/${t}/component`)),
    ...blogTiles.map((t) => mkEntry(`@mosetta/blog-kit@0.0.1/${t}/component`)),
    ...i18nTiles.map((t) => mkEntry(`@mosetta/i18n-kit@0.0.1/${t}/component`)),
  ];
  const platformPrivate = [
    mkEntry('@mosetta/editor@0.0.1/mcp/server'),
  ];
  const cabinetPublic = [
    mkEntry('@mosetta/cabinet@0.0.1/home/component'),
    mkEntry('@mosetta/cabinet@0.0.1/login/component'),
  ];
  const cabinetPrivate = [];
  return { platformPublic, platformPrivate, cabinetPublic, cabinetPrivate };
}

function createVpsSeedFetchMock({
  projects = [
    { id: 'proj-cab', subdomain: 'cabinet', namespace: 'cabinet', storage_prefix: 'cabinet' },
    { id: 'proj-tpl', subdomain: 'template', namespace: 'template', storage_prefix: 'template' },
    { id: 'proj-lnd', subdomain: 'landing', namespace: 'landing', storage_prefix: 'landing' },
  ],
  alreadySeeded = false,
} = {}) {
  const s3Puts = [];
  const sqlCalls = [];

  const fetchImpl = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = (init.method ?? 'GET').toUpperCase();
    const parsed = new URL(url);

    if (parsed.pathname === '/v2/pipeline') {
      const body = JSON.parse(String(init.body ?? '{}'));
      const execReq = (body.requests ?? []).find((r) => r.type === 'execute' && !String(r.stmt?.sql ?? '').startsWith('PRAGMA'));
      const sql = String(execReq?.stmt?.sql ?? '');
      const args = (execReq?.stmt?.args ?? []).map((a) => a?.value ?? null);
      sqlCalls.push({ sql, args });

      if (sql.includes('FROM projects')) {
        return new Response(
          JSON.stringify(makeHranaResponse(
            ['id', 'subdomain', 'namespace', 'storage_prefix'],
            projects.map((p) => [p.id, p.subdomain, p.namespace, p.storage_prefix]),
          )),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (sql.includes('FROM project_content_heads')) {
        const rows = alreadySeeded ? [[1]] : [];
        return new Response(
          JSON.stringify(makeHranaResponse(['revision'], rows)),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          results: (body.requests ?? []).map((r) => (
            r.type === 'close'
              ? { type: 'ok', response: { type: 'close' } }
              : { type: 'ok', response: { type: 'execute', result: { cols: [], rows: [] } } }
          )),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (method === 'HEAD' && parsed.pathname.endsWith('/manifest.json')) {
      return new Response('', { status: alreadySeeded ? 200 : 404 });
    }
    if (method === 'PUT') {
      const bodyText = Buffer.isBuffer(init.body)
        ? init.body.toString('utf8')
        : init.body instanceof Uint8Array
          ? Buffer.from(init.body).toString('utf8')
          : String(init.body ?? '');
      s3Puts.push({ pathname: parsed.pathname, body: bodyText });
      return new Response('', { status: 200, headers: { etag: '"mock-etag"' } });
    }
    return new Response('Not Found', { status: 404 });
  };

  return { fetchImpl, s3Puts, sqlCalls };
}

function copyTsLibsIntoMemoryFs(mfs) {
  const tsLibDir = path.dirname(require.resolve('typescript'));
  for (const file of fs.readdirSync(tsLibDir)) {
    if (file.startsWith('lib.es') && file.endsWith('.d.ts')) {
      mfs.set(`/ts-lib/${file}`, fs.readFileSync(path.join(tsLibDir, file)));
    }
  }
}

describe('Feature 9: dev-runtime, scaffold, create-mosetta & browser-forge', () => {
  describe('Tier 1: Core dev serving, devDependencies discovery, scaffolding & lock/typecheck', () => {
    it('F9-T1.1 dev-runtime startDevServer (port: 0) binds ephemeral port and serves <pkg>@<ver>/<tile>/<tileBase>.<facet>.js, <tileBase>.styles.css, deps/, and index.json', async () => {
      const wsDir = tracker.makeTempDir('pnp-f9-devserve-');
      const helperDir = path.join(wsDir, 'vendor', 'helper-pkg');
      const appDir = path.join(wsDir, 'apps', 'dev-serve');
      const stubs = createMinimalFrameworkStubs(wsDir);

      writeFiles(helperDir, {
        'package.json': JSON.stringify({
          name: 'helper-pkg',
          version: '2.0.0',
          type: 'module',
          exports: { '.': './index.js', './format': './format.js' },
        }, null, 2),
        'index.js': 'export const rootTag = () => "helper-root";\n',
        'format.js': 'export const fmt = (v) => `[${v}]`;\n',
      });

      createPalettePackage(appDir, {
        name: '@acme/dev-serve',
        version: '1.0.0',
        dependencies: { ...stubs.dependencyVersions, 'helper-pkg': '^2.0.0' },
        linkedDependencies: { ...stubs.linkedPackages, 'helper-pkg': helperDir },
        includeLockfile: true,
        exports: { './card': './tiles/card/card.component.tsx' },
        mosetta: { title: 'Dev Serve' },
        fileMap: {
          'tiles/card/card.component.tsx': componentSource('DevServeCard', {
            cssImport: './card.styles.css',
            depImport: "import { rootTag } from 'helper-pkg';\nimport { fmt } from 'helper-pkg/format';",
            depExpr: '[rootTag(), fmt("ok")]',
          }),
          'tiles/card/card.styles.css': stylesSource('.dev-card', 'rgb(1, 2, 3)'),
        },
      });

      const { state } = await buildInMemory(appDir, { mode: 'development' });
      const buildStore = createMemoryBuildStore(state.fs.files);
      const server = await startDevServer({
        port: 0,
        appRoot: appDir,
        contentRoot: appDir,
        buildStore,
        log: () => {},
      });
      shutdownCallbacks.push(() => server.close());

      expect(server.port).toBeGreaterThan(0);
      expect(server.port).not.toBe(3000);

      const compRes = await fetch(`${server.origin}/@acme/dev-serve@1.0.0/card/card.component.js`);
      expect(compRes.status).toBe(200);
      expect(await compRes.text()).toContain('"@acme/dev-serve@1.0.0/card/component"');

      const cssRes = await fetch(`${server.origin}/@acme/dev-serve@1.0.0/card/card.styles.css`);
      expect(cssRes.status).toBe(200);
      expect(await cssRes.text()).toContain('rgb(1, 2, 3)');

      const depRootRes = await fetch(`${server.origin}/deps/helper-pkg@2.0.0/helper-pkg@2.0.0.js`);
      expect(depRootRes.status).toBe(200);
      const depSubRes = await fetch(`${server.origin}/deps/helper-pkg@2.0.0/format.js`);
      expect(depSubRes.status).toBe(200);

      const catalogRes = await fetch(`${server.origin}/index.json`);
      expect(catalogRes.status).toBe(200);
      const catalogText = await catalogRes.text();
      expect(LEGACY_NS_RE.test(catalogText)).toBe(false);
      const manifestRes = await fetch(`${server.origin}/@acme/dev-serve@1.0.0/manifest.json`);
      expect(manifestRes.status).toBe(200);
      expect(LEGACY_NS_RE.test(await manifestRes.text())).toBe(false);
    }, COLD_BUILD_TIMEOUT);

    it('F9-T1.2 mosetta dev (startDev on freePort) auto-discovers devDependencies palettes and skips mosetta.excludeLibraries', async () => {
      const wsDir = tracker.makeTempDir('pnp-f9-devdeps-');
      const prodKitDir = path.join(wsDir, 'packages', 'prod-kit');
      const devKitDir = path.join(wsDir, 'packages', 'dev-kit');
      const nestedKitDir = path.join(wsDir, 'packages', 'nested-kit');
      const excludedKitDir = path.join(wsDir, 'packages', 'excluded-kit');
      const appDir = path.join(wsDir, 'apps', 'app');
      const stubs = createMinimalFrameworkStubs(wsDir);
      const pageBundle = (reference, name) => JSON.stringify({
        format: 1,
        entries: [{ kind: 'pages', name, document: { id: name, pattern: '/' + name, reference, children: [] } }],
      });

      createPalettePackage(nestedKitDir, {
        name: '@acme/nested-kit',
        version: '2.0.0',
        dependencies: stubs.dependencyVersions,
        exports: { './welcome': './tiles/welcome/welcome.component.tsx' },
        mosetta: { title: 'Nested Kit' },
        fileMap: {
          'tiles/welcome/welcome.component.tsx': componentSource('Welcome'),
          'site-pages.json': pageBundle('@acme/nested-kit@2.0.0/welcome', 'welcome'),
        },
      });

      createPalettePackage(prodKitDir, {
        name: '@acme/prod-kit',
        version: '1.0.0',
        dependencies: { ...stubs.dependencyVersions, '@acme/nested-kit': 'workspace:*' },
        exports: { './banner': './tiles/banner/banner.component.tsx' },
        mosetta: { title: 'Prod Kit' },
        fileMap: { 'tiles/banner/banner.component.tsx': componentSource('ProdBanner') },
      });
      createPalettePackage(devKitDir, {
        name: '@acme/dev-kit',
        version: '0.2.0',
        dependencies: stubs.dependencyVersions,
        exports: { './inspector': './tiles/inspector/inspector.component.tsx' },
        mosetta: { title: 'Dev Kit' },
        fileMap: {
          'tiles/inspector/inspector.component.tsx': componentSource('DevInspector'),
          'site-pages.json': pageBundle('@acme/dev-kit@0.2.0/inspector', 'inspector'),
        },
      });
      createPalettePackage(excludedKitDir, {
        name: '@acme/excluded-kit',
        version: '1.0.0',
        dependencies: stubs.dependencyVersions,
        exports: { './hidden': './tiles/hidden/hidden.component.tsx' },
        mosetta: { title: 'Excluded Kit' },
        fileMap: { 'tiles/hidden/hidden.component.tsx': componentSource('ExcludedHidden') },
      });

      createPalettePackage(appDir, {
        name: '@acme/app',
        version: '0.1.0',
        dependencies: {
          ...stubs.dependencyVersions,
          '@acme/prod-kit': 'workspace:*',
          '@acme/excluded-kit': 'workspace:*',
        },
        devDependencies: { '@acme/dev-kit': 'workspace:*' },
        exports: { './home': './tiles/home/home.component.tsx' },
        mosetta: { title: 'App', excludeLibraries: ['@acme/excluded-kit'] },
        fileMap: { 'tiles/home/home.component.tsx': componentSource('AppHome') },
      });

      writePnpmLockfile(wsDir, {
        importers: {
          'apps/app': {
            dependencies: {
              ...stubs.linkedPackages,
              '@acme/prod-kit': prodKitDir,
              '@acme/excluded-kit': excludedKitDir,
            },
            devDependencies: { '@acme/dev-kit': devKitDir },
          },
          'packages/prod-kit': { dependencies: { ...stubs.linkedPackages, '@acme/nested-kit': nestedKitDir } },
          'packages/nested-kit': { dependencies: stubs.linkedPackages },
          'packages/dev-kit': { dependencies: stubs.linkedPackages },
          'packages/excluded-kit': { dependencies: stubs.linkedPackages },
        },
      });

      const port = await freePort();
      const dev = await startDev({
        ...nodeBinding,
        root: appDir,
        contentRoot: appDir,
        port,
        typecheck: false,
        quiet: true,
      });
      shutdownCallbacks.push(() => dev.shutdown());

      expect((await fetch(`${dev.origin}/@acme/app@0.1.0/home/home.component.js`)).status).toBe(200);
      expect((await fetch(`${dev.origin}/@acme/prod-kit@1.0.0/banner/banner.component.js`)).status).toBe(200);
      expect((await fetch(`${dev.origin}/@acme/dev-kit@0.2.0/inspector/inspector.component.js`)).status).toBe(200);
      expect((await fetch(`${dev.origin}/@acme/excluded-kit@1.0.0/hidden/hidden.component.js`)).status).toBe(404);

      const index = await (await fetch(`${dev.origin}/index.json`)).json();
      expect(index.palettes['@acme/dev-kit']?.versions).toContain('0.2.0');
      expect(index.palettes['@acme/excluded-kit']).toBeUndefined();
      const devKitManifest = await (await fetch(`${dev.origin}/@acme/dev-kit@0.2.0/manifest.json`)).json();
      expect(devKitManifest.entities.map((d) => d.id)).toContain('@acme/dev-kit@0.2.0/inspector/component');

      const nestedBundleKey = '@acme/nested-kit@2.0.0/site-pages.json';
      const devBundleKey = '@acme/dev-kit@0.2.0/site-pages.json';
      const nested = await fetch(`${dev.origin}/${nestedBundleKey}`);
      expect(nested.status).toBe(200);
      const packed = await nested.json();
      expect(packed).toMatchObject({ palette: '@acme/nested-kit', version: '2.0.0', entries: [{ name: 'welcome' }] });
      expect((await fetch(`${dev.origin}/${devBundleKey}`)).status).toBe(200);
      const outDir = tracker.makeTempDir('nested-palette-pages-');
      const built = await buildPaletteViaCli({ rootDir: appDir, outDir });
      expect(built.status, built.stderr || built.stdout).toBe(0);
      expect(readJson(path.join(outDir, 'public', nestedBundleKey))).toEqual(packed);
      expect(fs.existsSync(path.join(outDir, 'public', devBundleKey))).toBe(false);

      fs.writeFileSync(path.join(nestedKitDir, 'site-pages.json'), pageBundle('@acme/nested-kit@2.0.0/welcome', 'updated'));
      await expect.poll(async () => {
        const response = await fetch(`${dev.origin}/${nestedBundleKey}`);
        return response.ok ? (await response.json()).entries[0]?.name : null;
      }).toBe('updated');
    }, COLD_BUILD_TIMEOUT);

    it('F9-T1.3 create-mosetta CLI scaffolds a package-native project without legacy manifest or legacy ns tokens', async () => {
      const baseDir = tracker.makeTempDir('pnp-f9-create-');
      const res = await runCreateMosettaCli(['my-site', '--template', 'starter', '--yes'], { cwd: baseDir });
      expect(res.status, res.stderr || res.stdout).toBe(0);

      const projectDir = path.join(baseDir, 'my-site');
      expect(fs.existsSync(path.join(projectDir, LEGACY_MANIFEST_NAME))).toBe(false);
      assertCleanPackageManifest(readJson(path.join(projectDir, 'package.json')), 'create-mosetta starter');

      const gitignore = fs.readFileSync(path.join(projectDir, '.gitignore'), 'utf8');
      expect(gitignore).toMatch(/^\.mosetta\/?$/m);

      const homePage = readJson(path.join(projectDir, 'pages', 'home', 'versions', '1.json'));
      const refs = collectBlueprintRefs(homePage);
      expect(refs.length).toBeGreaterThan(0);
      for (const ref of refs) {
        expect(CANONICAL_REF_RE.test(ref), `non-canonical ref: ${ref}`).toBe(true);
      }

      for (const rel of ['README.md', 'AGENTS.md', 'pages/home/versions/1.json']) {
        const full = path.join(projectDir, rel);
        if (fs.existsSync(full)) {
          const text = fs.readFileSync(full, 'utf8');
          expect(LEGACY_NS_RE.test(text), `${rel}: legacy ns`).toBe(false);
          expect(LEGACY_MANIFEST_RE.test(text), `${rel}: legacy manifest`).toBe(false);
        }
      }
    });

    it('F9-T1.4 ProjectScaffold generates starter, blank, and blog templates for scoped & unscoped names without legacy manifests', () => {
      const scaffold = new ProjectScaffold();
      const cases = [
        ['starter', '@acme/starter-app'],
        ['blank', 'blank-app'],
        ['blog', '@acme/blog-app'],
      ];

      for (const [template, name] of cases) {
        const files = scaffold.generate({ name, template, version: '0.1.0' });
        expect(files.has(LEGACY_MANIFEST_NAME), `${template}: unexpected legacy manifest`).toBe(false);
        const pkg = JSON.parse(files.get('package.json'));
        assertCleanPackageManifest(pkg, `${template}:${name}`);

        for (const [relPath, content] of files.entries()) {
          expect(LEGACY_NS_RE.test(content), `${template}/${relPath}: legacy ns`).toBe(false);
          if (/^pages\/[^/]+\/versions\/\d+\.json$/.test(relPath)) {
            for (const ref of collectBlueprintRefs(JSON.parse(content))) {
              expect(CANONICAL_REF_RE.test(ref), `${template}/${relPath}: ${ref}`).toBe(true);
            }
          }
        }
      }
    });

    it('F9-T1.5 TileScaffold + mosetta add tile creates a portable tile that builds via CLI into <pkg>@<ver>/<tile>/<facet>', async () => {
      const rootDir = tracker.makeTempDir('pnp-f9-addtile-');
      const outDir = tracker.makeTempDir('pnp-f9-addtile-out-');

      createPalettePackage(rootDir, {
        name: '@acme/tile-app',
        version: '0.1.0',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: { './home': './tiles/home/home.component.tsx' },
        mosetta: { title: 'Tile App' },
        fileMap: { 'tiles/home/home.component.tsx': componentSource('Home') },
      });

      const addRes = await runMosettaCli(
        ['add', 'tile', 'pricingCard', '--server', '--root', rootDir],
        { cwd: rootDir },
      );
      expect(addRes.status, addRes.stderr || addRes.stdout).toBe(0);
      expect(fs.existsSync(path.join(rootDir, LEGACY_MANIFEST_NAME))).toBe(false);

      const buildRes = await buildPaletteViaCli({ rootDir, outDir });
      expect(buildRes.status, buildRes.stderr || buildRes.stdout).toBe(0);
      expect(fs.existsSync(path.join(outDir, 'public', '@acme', 'tile-app@0.1.0', 'pricingCard', 'pricingCard.component.js'))).toBe(true);
      expect(fs.existsSync(path.join(outDir, 'public', '@acme', 'tile-app@0.1.0', 'pricingCard', 'pricingCard.styles.css'))).toBe(true);
      expect(fs.existsSync(path.join(outDir, 'private', '@acme', 'tile-app@0.1.0', 'pricingCard', 'pricingCard.server.mjs'))).toBe(true);
    }, COLD_BUILD_TIMEOUT);

    it('F9-T1.6 @mosetta/browser-forge resolves scoped pnpm-lock.yaml v9 and typechecks package.json#exports outside tiles/', async () => {
      const pkgJson = JSON.stringify({
        name: '@acme/forge-app',
        version: '0.1.0',
        dependencies: { '@acme/ui-kit': '^1.0.0' },
        exports: { './card': './src/blocks/card.component.tsx' },
        mosetta: { title: 'Forge App' },
      });
      const lockRes = await resolvePnpmLockV9({
        packageJson: pkgJson,
        fetchMetadata: async (pkgName) => {
          if (pkgName !== '@acme/ui-kit') return null;
          return {
            name: '@acme/ui-kit',
            versions: {
              '1.2.0': {
                version: '1.2.0',
                dist: { tarball: 'https://registry.example.test/@acme/ui-kit/-/ui-kit-1.2.0.tgz', integrity: 'sha512-stub' },
              },
            },
          };
        },
      });
      expect(lockRes.ok).toBe(true);
      expect(lockMatchesPackageJson(pkgJson, lockRes.lockYaml)).toBe(true);
      expect(parseLockPackages(lockRes.lockYaml).some((p) => p.name === '@acme/ui-kit' && p.version === '1.2.0')).toBe(true);

      const mfs = new MutableMemoryFileSystem();
      copyTsLibsIntoMemoryFs(mfs);
      mfs.writeText('/palette/package.json', pkgJson);
      mfs.writeText(
        '/palette/node_modules/.pnpm/@acme+ui-kit@1.2.0/node_modules/@acme/ui-kit/package.json',
        JSON.stringify({ name: '@acme/ui-kit', version: '1.2.0', exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } } }),
      );
      mfs.writeText(
        '/palette/node_modules/.pnpm/@acme+ui-kit@1.2.0/node_modules/@acme/ui-kit/dist/index.js',
        'export const renderBadge = (label) => String(label);',
      );
      mfs.writeText(
        '/palette/node_modules/.pnpm/@acme+ui-kit@1.2.0/node_modules/@acme/ui-kit/dist/index.d.ts',
        'export declare function renderBadge(label: string): string;',
      );

      const cardFile = '/palette/src/blocks/card.component.tsx';
      mfs.writeText(cardFile, 'import { renderBadge } from "@acme/ui-kit";\nexport const badge: string = renderBadge("ok");\n');

      const checker = new PaletteTypeChecker({
        ts,
        fs: mfs,
        root: '/palette',
        libDir: '/ts-lib',
        typesDir: '/palette/node_modules/@types',
        resolver: {
          resolve: (spec) => (
            spec === '@acme/ui-kit'
              ? '/palette/node_modules/.pnpm/@acme+ui-kit@1.2.0/node_modules/@acme/ui-kit/dist/index.js'
              : null
          ),
        },
      });
      try {
        const clean = checker.check();
        expect(clean.fileCount).toBeGreaterThanOrEqual(1);
        expect(clean.ok).toBe(true);

        mfs.writeText(cardFile, 'import { renderBadge } from "@acme/ui-kit";\nexport const badge: string = renderBadge(123);\n');
        const broken = checker.check();
        expect(broken.ok).toBe(false);
        expect(broken.diagnostics.some((d) => d.code === 2345)).toBe(true);
      } finally {
        checker.dispose();
      }
    });
  });

  describe('Tier 2: Edge cases, traversal/fallback/resilience, workbench & scaffold validation', () => {
    it('F9-T2.1 dev-runtime startDevServer serves nested & conditional exports, hides private <tileBase>.server.mjs, and blocks path traversal', async () => {
      const rootDir = tracker.makeTempDir('pnp-f9-edge-');
      createPalettePackage(rootDir, {
        name: '@acme/edge-dev',
        version: '1.0.0',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: {
          './post-list': {
            'mosetta:component': './src/postList/view.tsx',
            'mosetta:server': './src/postList/actions.ts',
          },
          './forms/button': './src/forms/button.component.tsx',
        },
        mosetta: { title: 'Edge Dev' },
        fileMap: {
          'src/postList/view.tsx': componentSource('PostList'),
          'src/postList/actions.ts': serverSource('listPosts'),
          'src/forms/button.component.tsx': componentSource('FormsButton'),
        },
      });

      const { state } = await buildInMemory(rootDir, { mode: 'development' });
      const buildStore = createMemoryBuildStore(state.fs.files);
      const server = await startDevServer({
        port: 0,
        appRoot: rootDir,
        contentRoot: rootDir,
        buildStore,
        log: () => {},
      });
      shutdownCallbacks.push(() => server.close());

      expect((await fetch(`${server.origin}/@acme/edge-dev@1.0.0/forms/button/button.component.js`)).status).toBe(200);
      expect((await fetch(`${server.origin}/@acme/edge-dev@1.0.0/post-list/post-list.component.js`)).status).toBe(200);
      expect((await fetch(`${server.origin}/@acme/edge-dev@1.0.0/missing/missing.component.js`)).status).toBe(404);
      expect((await fetch(`${server.origin}/@acme/edge-dev@1.0.0/post-list/post-list.server.mjs`)).status).toBe(404);
      expect([400, 404]).toContain((await fetch(`${server.origin}/@acme/edge-dev@1.0.0/../package.json`)).status);
      expect([400, 404]).toContain((await fetch(`${server.origin}/%2e%2e/package.json`)).status);
    }, COLD_BUILD_TIMEOUT);

    it('F9-T2.2 WorkbenchScaffold and devVirtualWorkbench resolve canonical @mosetta/editor@<ver>/page/component without legacy manifest', async () => {
      expect(WorkbenchScaffold.editorVersionFromCatalog([{ id: '@acme/other@1.0.0/card/component' }])).toBeNull();
      expect(WorkbenchScaffold.editorVersionFromCatalog([{ id: '@mosetta/editor@0.0.94/page/component' }])).toBe('0.0.94');

      const wbFiles = new WorkbenchScaffold().generate({ editorVersion: '0.0.94' });
      const wbDoc = wbFiles.get('pages/workbench/versions/1.json');
      expect(LEGACY_NS_RE.test(wbDoc)).toBe(false);
      const wbParsed = JSON.parse(wbDoc);
      expect(wbParsed.reference).toBe('@mosetta/editor@0.0.94/page');
      expect(wbParsed.fallback).toBe('@mosetta/editor@0.0.94/hostFallback');
      expect(wbParsed.children[0].reference).toBe('@mosetta/editor@live/workbench/prefab');

      const appRoot = tracker.makeTempDir('pnp-f9-wb-');
      createPalettePackage(appRoot, {
        name: '@acme/wb-site',
        version: '0.1.0',
        exports: { './home': './tiles/home/home.component.tsx' },
        mosetta: { title: 'WB Site' },
        fileMap: { 'tiles/home/home.component.tsx': componentSource('WbHome') },
      });

      const wbCatalogFiles = Object.fromEntries(
        [...threeTierFiles([
          { id: '@mosetta/editor@0.0.94/page/component', key: '@mosetta/editor@0.0.94/page/page.component.js', dependencies: [] },
        ])].map(([rel, body]) => [`public/${rel}`, body]),
      );
      const runtime = await createMemoryDevRuntime({
        appRoot,
        files: wbCatalogFiles,
        log: () => {},
      });
      shutdownCallbacks.push(() => runtime.close());

      const res = await runtime.fetch('/__mosetta__/pages/workbench/1.json');
      expect(res.status).toBe(200);
      const docText = await res.text();
      expect(LEGACY_NS_RE.test(docText)).toBe(false);
      const docJson = JSON.parse(docText);
      expect(docJson.reference).toBe('@mosetta/editor@0.0.94/page');
    });

    it('F9-T2.3 mosetta dev (startDev) keeps serving last good generation and reports build error in /__mosetta_dev__/status.json on missing export', async () => {
      const rootDir = tracker.makeTempDir('pnp-f9-resilient-');
      createPalettePackage(rootDir, {
        name: '@acme/resilient',
        version: '0.1.0',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: { './card': './tiles/card/card.component.tsx' },
        mosetta: { title: 'Resilient' },
        fileMap: { 'tiles/card/card.component.tsx': componentSource('ResilientCard') },
      });

      const dev = await startDev({
        ...nodeBinding,
        root: rootDir,
        contentRoot: rootDir,
        port: await freePort(),
        typecheck: false,
        quiet: true,
      });
      shutdownCallbacks.push(() => dev.shutdown());

      expect((await fetch(`${dev.origin}/@acme/resilient@0.1.0/card/card.component.js`)).status).toBe(200);

      const pkg = readJson(path.join(rootDir, 'package.json'));
      pkg.exports['./card'] = './tiles/card/missing.component.tsx';
      fs.writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify(pkg, null, 2));
      await dev.builder.rebuild(true);

      const statusRes = await fetch(`${dev.origin}/__mosetta_dev__/status.json`);
      expect(statusRes.status).toBe(200);
      const status = await statusRes.json();
      expect(status.ok).toBe(false);
      expect(String(status.build ?? '')).toMatch(/missing/i);
      expect((await fetch(`${dev.origin}/@acme/resilient@0.1.0/card/card.component.js`)).status).toBe(200);
    }, COLD_BUILD_TIMEOUT);

    it('F9-T2.4 ProjectScaffold, TileScaffold, ScaffoldWriter, and create-mosetta reject invalid names, semver, templates & overwrite conflicts', async () => {
      const proj = new ProjectScaffold();
      for (const badName of ['../evil', 'BadCaps', '.dot', 'a..b', '']) {
        expect(() => proj.generate({ name: badName })).toThrow(ScaffoldValidationError);
      }
      for (const badVer of ['1.0.0-alpha.1', '1.2']) {
        expect(() => proj.generate({ name: '@acme/valid', version: badVer })).toThrow(ScaffoldValidationError);
      }
      expect(() => proj.generate({ name: '@acme/valid', template: 'invalid' })).toThrow(ScaffoldValidationError);

      const tile = new TileScaffold();
      expect(() => tile.generate({ name: 'validTile', ui: false, server: false })).toThrow(ScaffoldValidationError);
      for (const badTile of ['BadTile', '123x']) {
        expect(() => tile.generate({ name: badTile })).toThrow(ScaffoldValidationError);
      }

      const dir = tracker.makeTempDir('pnp-f9-conflict-');
      writeFiles(dir, { 'package.json': '{"name":"existing"}' });
      const writer = new ScaffoldWriter();
      expect(() => writer.write(dir, new Map([['package.json', '{}']]), { overwrite: false }))
        .toThrow(ScaffoldConflictError);

      const cliRes = await runCreateMosettaCli(['../escape-dir', '--yes'], { cwd: dir });
      expect(cliRes.status).not.toBe(0);
    });

    it('F9-T2.5 CiScaffold generates GitHub & GitLab CI templates without legacy manifest or legacy ns and rejects invalid inputs', () => {
      const ci = new CiScaffold();
      for (const provider of ['github', 'gitlab']) {
        const result = ci.generate({ provider, branch: 'main', packageManager: 'pnpm' });
        expect(result.files.size).toBeGreaterThan(0);
        for (const [relPath, content] of result.files.entries()) {
          expect(content, `${provider}/${relPath}`).toContain('MOSETTA_TOKEN');
          expect(content, `${provider}/${relPath}`).toContain('mosetta push');
          expect(LEGACY_MANIFEST_RE.test(content), `${provider}/${relPath}: legacy manifest`).toBe(false);
          expect(LEGACY_NS_RE.test(content), `${provider}/${relPath}: legacy ns`).toBe(false);
        }
      }

      expect(() => ci.generate({ provider: 'circleci' })).toThrow(ScaffoldValidationError);
      expect(() => ci.generate({ provider: 'github', branch: 'main; echo pwn' })).toThrow(ScaffoldValidationError);
    });

    it('F9-T2.6 @mosetta/browser-forge handles lock fallbacks, malformed manifest, SHA-512 mismatch & clean workerEntry.mjs', async () => {
      const overridesRes = await resolvePnpmLockV9({
        packageJson: JSON.stringify({
          name: '@acme/app',
          version: '1.0.0',
          dependencies: { react: '^19.0.0' },
          pnpm: { overrides: { react: '19.0.0' } },
        }),
        fetchMetadata: async () => null,
      });
      expect(overridesRes).toMatchObject({ ok: false, fallback: true });

      const linkRes = await resolvePnpmLockV9({
        packageJson: JSON.stringify({
          name: '@acme/app',
          version: '1.0.0',
          dependencies: { '@acme/local-kit': 'workspace:*' },
        }),
        fetchMetadata: async () => null,
      });
      expect(linkRes).toMatchObject({ ok: false, fallback: true });

      const badJsonRes = await resolvePnpmLockV9({
        packageJson: '{broken',
        fetchMetadata: async () => null,
      });
      expect(badJsonRes).toMatchObject({ ok: false, fallback: false });

      const payload = new TextEncoder().encode('original-tarball-bytes');
      const goodDigest = crypto.createHash('sha512').update(payload).digest('base64');
      await expect(verifyIntegrity(payload, `sha512-${goodDigest}`, 'pkg@1.0.0')).resolves.toBeUndefined();
      await expect(verifyIntegrity(new TextEncoder().encode('tampered'), `sha512-${goodDigest}`, 'pkg@1.0.0')).rejects.toThrow();

      const workerEntryText = fs.readFileSync(
        path.join(MOSETTA_ROOT, 'packages', 'browser-forge', 'scripts', 'workerEntry.mjs'),
        'utf8',
      );
      expect(LEGACY_MANIFEST_RE.test(workerEntryText)).toBe(false);
      expect(LEGACY_NS_RE.test(workerEntryText)).toBe(false);
    });
  });
});

describe('Feature 13: Tools, compose scripts, CI workflows & VPS deploy scripts', () => {
  describe('Tier 1: Core docs gathering/checking, PR preview, CI workflows & VPS seeding', () => {
    it('F13-T1.1 tools/docs/gather.mjs discovers tiles via package.json#exports + mosetta without legacy manifest', () => {
      const repoDir = tracker.makeTempDir('pnp-f13-gather-');
      createPalettePackage(path.join(repoDir, 'packages', 'kit-one'), {
        name: '@acme/kit-one',
        version: '1.0.0',
        exports: {
          './badge': './src/badge/badge.component.tsx',
          './modal': { 'mosetta:component': './src/modal/view.tsx' },
        },
        mosetta: { title: 'Kit One' },
        fileMap: {
          'src/index.ts': '/**\n * @doc Kit One Root\n * Root entry.\n */\nexport const ok = true;\n',
          'src/badge/badge.component.tsx': componentSource('Badge', {
            docComment: '/**\n * @doc Badge Tile\n * Renders a badge.\n */',
          }),
          'src/modal/view.tsx': componentSource('Modal', {
            docComment: '/**\n * @doc Modal Tile\n * Renders a modal.\n */',
          }),
        },
      });
      createPalettePackage(path.join(repoDir, 'packages', 'private-helper'), {
        name: '@acme/private-helper',
        version: '0.1.0',
        privateFlag: true,
        exports: { '.': './src/index.ts' },
        mosetta: { title: 'Private Helper' },
        fileMap: {
          'src/index.ts': '/**\n * @doc Private Helper\n * Internal only.\n */\nexport const internal = true;\n',
        },
      });
      createPalettePackage(path.join(repoDir, 'apps', 'docs'), {
        name: '@mosetta/docs',
        version: '0.1.0',
        privateFlag: true,
        exports: { './*': './tiles/*/index.component.tsx' },
        mosetta: { title: 'Mosetta Docs' },
        fileMap: {
          'tiles/callout/index.component.tsx': componentSource('Callout', {
            docComment: '/**\n * @doc Callout Tile\n * Callout block.\n */',
          }),
        },
      });

      const tiles = knownTilesOf(repoDir);
      expect(tiles.has('@acme/kit-one/badge')).toBe(true);
      expect(tiles.has('@acme/kit-one/modal')).toBe(true);
      expect(tiles.has('@mosetta/docs/callout')).toBe(true);

      const docs = gatherDocs(repoDir);
      expect(docs.knownTiles.has('@mosetta/docs/callout')).toBe(true);
      const names = docs.documented.map((p) => p.name);
      expect(names).toContain('@acme/kit-one');
      expect(names).not.toContain('@acme/private-helper');
      expect(names).not.toContain('@mosetta/docs');
      const kitOne = docs.documented.find((p) => p.name === '@acme/kit-one');
      expect(kitOne?.modules.some((m) => m.kind === 'tile')).toBe(true);
    });

    it('F13-T1.2 node tools/docs/docs.mjs check and site --out pass cleanly on documented public palettes with zero legacy tokens', async () => {
      const docsBin = path.join(MOSETTA_ROOT, 'tools', 'docs', 'docs.mjs');
      const outDir = tracker.makeTempDir('pnp-f13-docs-out-');

      const checkRes = await runNodeBin(docsBin, ['check'], { cwd: MOSETTA_ROOT });
      expect(checkRes.status, checkRes.stderr || checkRes.stdout).toBe(0);
      expect(checkRes.stdout).toContain('0 problem(s)');

      const siteRes = await runNodeBin(docsBin, ['site', '--out', outDir], { cwd: MOSETTA_ROOT });
      expect(siteRes.status, siteRes.stderr || siteRes.stdout).toBe(0);

      for (const fileName of ['mosetta.md', 'index.html']) {
        const text = fs.readFileSync(path.join(outDir, fileName), 'utf8');
        expect(text).toContain('@mosetta/ui-kit-react');
        expect(text).toContain('@mosetta/blog-kit');
        expect(text).toContain('@mosetta/i18n-kit');
        expect(text).not.toContain('**mosetta-ui**');
        expect(text).not.toContain('**mosetta-blog**');
        expect(text).not.toContain('**mosetta-i18n**');
        expect(LEGACY_DOCS_SITE_RE.test(text), `${fileName}: stale docs pkg`).toBe(false);
        expect(LEGACY_MANIFEST_RE.test(text), `${fileName}: legacy manifest`).toBe(false);
        expect(LEGACY_NS_RE.test(text), `${fileName}: legacy ns`).toBe(false);
      }
    });

    it('F13-T1.3 tools/docs/sitePages.mjs builds pages with canonical @mosetta/docs & @mosetta/ui-kit-react refs and @preview blocks', () => {
      const index = new DocIndex();
      const uiModule = {
        address: '@mosetta/ui-kit-react/card',
        owner: '@mosetta/ui-kit-react',
        name: 'card',
        kind: 'tile',
        title: 'Card',
        body: 'Card block.',
        files: ['tiles/card/card.component.tsx'],
        sections: [],
      };
      index.add(uiModule);

      const documented = [
        {
          name: '@mosetta/ui-kit-react',
          description: 'UI kit',
          palette: { title: 'UI Kit' },
          owners: ['@mosetta/ui-kit-react'],
          modules: [uiModule],
        },
        {
          name: '@mosetta/docs',
          description: 'Docs tiles',
          palette: { title: 'Docs' },
          owners: ['@mosetta/docs'],
          modules: [],
        },
      ];
      const guides = [
        {
          slug: 'getting-started',
          title: 'Getting Started',
          description: 'Intro guide',
          markdown: '# Intro\n\n@preview @mosetta/ui-kit-react/card | Card Preview | {"text":"hello"}\n',
        },
      ];

      const pages = docsSitePages({
        documented,
        index,
        refs: {
          ui: (tile) => `@mosetta/ui-kit-react@1.0.0/${tile}`,
          docs: (tile) => `@mosetta/docs@1.0.0/${tile}`,
          tile: (addr) => {
            if (addr === 'docs/demoMosaic') {
              throw new Error('legacy docs/demoMosaic address passed to refs.tile');
            }
            if (addr === '@mosetta/ui-kit-react/card') return '@mosetta/ui-kit-react@1.0.0/card';
            if (addr === '@mosetta/docs/demoMosaic') return '@mosetta/docs@1.0.0/demoMosaic';
            return null;
          },
        },
        guides,
      });

      const homePage = pages.find((p) => p.route === '/');
      expect(homePage).toBeTruthy();
      expect(pages.some((p) => p.route.includes('getting-started'))).toBe(true);

      const uiPkgPage = pages.find((p) => p.route === '/ui-kit-react');
      expect(uiPkgPage?.layout?.settings?.sectionLabel).toMatch(/Tile Palette.*@mosetta\/ui-kit-react/);

      const pkgGrid = (homePage?.layout?.children ?? []).find((n) => n.settings?.heading === 'Packages & Tile Palettes');
      const pkgItems = pkgGrid ? JSON.parse(pkgGrid.settings.itemsJson) : [];
      const uiCard = pkgItems.find((item) => item.title === '@mosetta/ui-kit-react');
      expect(uiCard?.badge).toBeTruthy();
      expect(uiCard?.badge).not.toMatch(/^\d+ mod$/);

      const serialized = JSON.stringify(pages);
      expect(LEGACY_NS_RE.test(serialized)).toBe(false);
      expect(LEGACY_DOCS_SITE_RE.test(serialized)).toBe(false);
      expect(serialized).toContain('@mosetta/ui-kit-react@1.0.0/card');
      expect(serialized).toContain('@mosetta/docs@1.0.0/demoMosaic');

      // Also verify PageBlocks.resolveTile fallback when refs.tile is omitted
      const fallbackPages = docsSitePages({
        documented,
        index,
        refs: {
          ui: (tile) => `@mosetta/ui-kit-react@1.0.0/${tile}`,
          docs: (tile) => `@mosetta/docs@1.0.0/${tile}`,
        },
        guides,
      });
      const fallbackSerialized = JSON.stringify(fallbackPages);
      expect(fallbackSerialized).toContain('@mosetta/docs@1.0.0/demoMosaic');
      expect(fallbackSerialized).toContain('@mosetta/ui-kit-react@1.0.0/card');
    });

    it('F13-T1.4 PR preview scripts in both repos classify changes and publish without touching legacy manifests', async () => {
      const mosettaResult = classifyMosettaChanges([
        'apps/cabinet/package.json',
        'apps/docs/guides/intro.md',
        'packages/core/src/naming.ts',
      ]);
      expect(mosettaResult.palettes.length).toBeGreaterThanOrEqual(2);
      expect(mosettaResult.hostAreas).toContain('packages/core');
      const mosettaResults = new Map(
        mosettaResult.palettes.flatMap((p) => [
          [`${p.name}:stage-cf`, { status: 'skipped', detail: 'no token' }],
          [`${p.name}:stage-vps`, { status: 'skipped', detail: 'no token' }],
        ]),
      );
      const mosettaBody = renderMosettaComment({
        ...mosettaResult,
        results: mosettaResults,
      });
      expect(mosettaBody).toContain('<!-- mosetta-draft-preview -->');

      if (HAS_CLOUD) {
        const { classifyChanges: classifyCloudChanges, renderComment: renderCloudComment } = await import(path.join(MOSETTA_CLOUD_ROOT, '.github/scripts/prPreview.mjs'));
        const cloudResult = classifyCloudChanges([
          'apps/landing/package.json',
          'apps/assistant/package.json',
          'packages/cloudflare/src/index.ts',
        ]);
        expect(cloudResult.palettes.length).toBe(2);
        expect(cloudResult.hostAreas).toContain('packages/cloudflare');
        const cloudResults = new Map(
          cloudResult.palettes.flatMap((p) => [
            [`${p.name}:stage-cf`, { status: 'skipped', detail: 'no token' }],
            [`${p.name}:stage-vps`, { status: 'skipped', detail: 'no token' }],
          ]),
        );
        const cloudBody = renderCloudComment({
          ...cloudResult,
          results: cloudResults,
        });
        expect(cloudBody).toContain('<!-- mosetta-draft-preview -->');
      }

      for (const scriptPath of [
        path.join(MOSETTA_ROOT, '.github', 'scripts', 'prPreview.mjs'),
        ...(HAS_CLOUD ? [path.join(MOSETTA_CLOUD_ROOT, '.github', 'scripts', 'prPreview.mjs')] : []),
      ]) {
        const text = fs.readFileSync(scriptPath, 'utf8');
        expect(LEGACY_MANIFEST_RE.test(text), `${scriptPath}: legacy manifest`).toBe(false);
        expect(LEGACY_DOCS_SITE_RE.test(text), `${scriptPath}: stale docs pkg`).toBe(false);
        expect(text).toMatch(/MOSETTA_CABINET|MOSETTA_TARGET|--cabinet|--target-path/);
      }
    });

    it('F13-T1.5 CI workflows (deploy-stages.yml & pr-preview.yml) in both repos use env/CLI flags with zero legacy tokens', () => {
      const workflowPaths = [
        path.join(MOSETTA_ROOT, '.github', 'workflows', 'deploy-stages.yml'),
        path.join(MOSETTA_ROOT, '.github', 'workflows', 'pr-preview.yml'),
        path.join(MOSETTA_CLOUD_ROOT, '.github', 'workflows', 'deploy-stages.yml'),
        path.join(MOSETTA_CLOUD_ROOT, '.github', 'workflows', 'pr-preview.yml'),
      ];

      for (const wfPath of HAS_CLOUD ? workflowPaths : workflowPaths.slice(0, 2)) {
        const text = fs.readFileSync(wfPath, 'utf8');
        expect(LEGACY_MANIFEST_RE.test(text), `${wfPath}: legacy manifest`).toBe(false);
        expect(LEGACY_NS_RE.test(text), `${wfPath}: legacy ns`).toBe(false);
        expect(LEGACY_DOCS_SITE_RE.test(text), `${wfPath}: stale docs pkg`).toBe(false);
      }

      const mosettaDeploy = fs.readFileSync(workflowPaths[0], 'utf8');
      expect(mosettaDeploy).toContain('MOSETTA_TOKEN');
      expect(mosettaDeploy).toMatch(/MOSETTA_CABINET|MOSETTA_TARGET|--cabinet|--target-path/);
    });

    it('flushes system pages only after accepting the packed palette, with a separate operator credential', () => {
      const workflows = [{ root: MOSETTA_ROOT, expected: 1 }, ...(HAS_CLOUD ? [{ root: MOSETTA_CLOUD_ROOT, expected: 2 }] : [])];
      for (const { root, expected } of workflows) {
        const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'deploy-stages.yml'), 'utf8');
        const steps = workflow.split(/^      - /m);
        const flushes = steps.flatMap((step, index) => step.includes('release.mjs flush --app') ? [index] : []);
        expect(flushes, root).toHaveLength(expected);
        for (const index of flushes) {
          const publish = steps[index - 1];
          const flush = steps[index];
          expect(publish, root).toMatch(/ pack --app "\$app"\s*\n.*push --root "\$app" .*--no-build/m);
          expect(publish, root).not.toContain('|| echo');
          expect(publish, root).not.toContain('MOSETTA_OPERATOR_TOKEN');
          expect(flush, root).toMatch(/MOSETTA_OPERATOR_TOKEN: \$\{\{ secrets\.(?:MOSETTA_API_TOKEN|MOSETTA_OPERATOR_TOKEN_STAGE(?:_VPS)?) \}\}/);
          expect(flush, root).not.toContain('MOSETTA_TOKEN:');
        }
      }
    });

    it('includes a palette page declaration in the exact build and push release', async () => {
      const rootDir = path.join(MOSETTA_ROOT, 'packages', 'blog-kit');
      const outDir = tracker.makeTempDir('managed-pages-build-');
      const version = '9.8.7';
      const palette = '@mosetta/blog-kit';
      const packageFile = path.join(rootDir, 'package.json');
      const source = fs.readFileSync(packageFile, 'utf8');
      const built = await buildPaletteViaCli({ rootDir, outDir, extraArgs: ['--version', version] });
      expect(built.status, built.stderr || built.stdout).toBe(0);
      expect(fs.readFileSync(packageFile, 'utf8')).toBe(source);
      const key = `${palette}@${version}/site-pages.json`;
      const declaration = readJson(path.join(outDir, 'public', key));
      expect(declaration).toMatchObject({
        format: 1, palette, version,
        entries: [
          { kind: 'pages', name: 'blog', document: { children: [
            { id: 'blogHeading' }, { reference: `${palette}@live/blogIntro/prefab` },
            { reference: `${palette}@${version}/articleList` },
          ] } },
          { kind: 'pages', name: 'blogArticle' },
          { kind: 'prefabs', name: 'blogIntro' },
        ],
      });
      const release = await manifestOf(builtDistribution(outDir, { paletteOnly: true }));
      expect(release.files.public).toEqual(expect.arrayContaining([{ key, size: expect.any(Number), sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }]));
      expect(release.files.private).not.toEqual(expect.arrayContaining([expect.objectContaining({ key })]));
    }, COLD_BUILD_TIMEOUT);

    it('packs Workbench with the app frame and the matching platform block versions', async () => {
      const pack = path.join(MOSETTA_ROOT, 'tools', 'system-pages', 'release.mjs');
      const editor = readJson(path.join(MOSETTA_ROOT, 'packages', 'editor', 'package.json')).version;
      const apps = [path.join(MOSETTA_ROOT, 'apps', 'cabinet'), path.join(MOSETTA_ROOT, 'apps', 'docs')];
      for (const app of apps) {
        const { name, version } = readJson(path.join(app, 'package.json'));
        const dist = tracker.makeTempDir('system-palette-pages-');
        const release = path.join(dist, 'public', `${name}@${version}`);
        fs.mkdirSync(release, { recursive: true });
        fs.writeFileSync(path.join(release, 'manifest.json'), JSON.stringify({ pkg: name, release: version }));
        const packed = await runNodeBin(pack, ['pack', '--app', app, '--dist', dist]);
        expect(packed.status, packed.stderr).toBe(0);
        const { entries } = readJson(path.join(release, 'site-pages.json'));
        const workbench = entries.find((entry) => entry.name === 'workbench');
        const root = name === '@mosetta/cabinet' ? `${name}@${version}/main` : `@mosetta/editor@${editor}/page`;
        expect(workbench).toMatchObject({
          locked: true,
          document: { reference: root, children: [{ reference: '@mosetta/editor@live/workbench/prefab' }] },
        });
        expect(entries.find((entry) => entry.name === 'mcp')).toMatchObject({
          locked: true,
          document: { reference: `@mosetta/editor@${editor}/mcp/server`, endpoint: { handler: 'mcp' } },
        });
        if (name === '@mosetta/docs') {
          expect(entries.find((entry) => entry.name === 'mcpReference')?.document.pattern).toBe('/mcp-reference');
        }
      }
    });

    it('F13-T1.6 deploy/vps/seed.mjs seeds cabinet, template, and landing using canonical <pkg>@<ver>/<tile> and <pkg>@live/<name>/prefab refs', async () => {
      const seedDir = tracker.makeTempDir('pnp-f13-vps-seed-');
      const cabinetDir = tracker.makeTempDir('pnp-f13-vps-cab-');
      const catalogs = makeVpsSeedCatalogs();

      const seedFiles = {};
      for (const [prefix, list] of [
        ['platform/public', catalogs.platformPublic],
        ['platform/private', catalogs.platformPrivate],
        ['cabinet/public', catalogs.cabinetPublic],
        ['cabinet/private', catalogs.cabinetPrivate],
      ]) {
        for (const [rel, body] of threeTierFiles(list)) {
          seedFiles[`${prefix}/${rel}`] = body;
        }
      }
      writeFiles(seedDir, seedFiles);
      writeFiles(cabinetDir, {
        'pages/home/page.json': JSON.stringify({ scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published' } }),
        'pages/home/versions/1.json': JSON.stringify({
          id: 'home',
          reference: '@mosetta/cabinet@0.0.1/home',
          pattern: '/',
          settings: {},
          children: [],
        }),
      });

      const { fetchImpl, s3Puts } = createVpsSeedFetchMock();
      const seeded = await seedSystemSiteContent(
        {
          S3_ACCESS_KEY_ID: 'vps-access',
          S3_SECRET_ACCESS_KEY: 'vps-secret-key',
          S3_INTERNAL_ENDPOINT: 'http://127.0.0.1:3900',
          SQLD_PRIMARY_URL: 'http://127.0.0.1:8080',
        },
        { seedDir, cabinetDir, force: true, fetchImpl },
      );

      expect(seeded).toEqual(['cabinet', 'template', 'landing']);
      expect(s3Puts.length).toBeGreaterThan(0);
      for (const put of s3Puts) {
        expect(LEGACY_NS_RE.test(put.body), `${put.pathname}: legacy ns`).toBe(false);
      }
      const allBodies = s3Puts.map((p) => p.body).join('\n');
      expect(allBodies).toContain('@mosetta/cabinet@0.0.1/home');
      expect(allBodies).toContain('@mosetta/editor@0.0.1/page');
      expect(allBodies).toContain('template@live/theme/prefab');
    });
  });

  describe('Tier 2: Edge cases, filtering, compose hygiene, empty-diff CI & idempotent/error VPS paths', () => {
    it('F13-T2.1 tools/docs/markdown.mjs & DocIndex support scoped @preview addresses and reject broken links and internal ADR leaks', () => {
      const blocks = markdownBlocks('@preview @mosetta/ui-kit-react/card | Card | {"text":"hi"}\n\n@preview bad..ref | Bad\n');
      const previews = blocks.filter((b) => b.type === 'preview');
      expect(previews).toHaveLength(2);
      expect(previews[0].error).toBeNull();
      expect(previews[0].tile).toBe('@mosetta/ui-kit-react/card');
      expect(previews[1].error).toBeTruthy();

      const index = new DocIndex();
      index.add({
        address: '@acme/pkg/demo',
        owner: '@acme/pkg',
        name: 'demo',
        kind: 'module',
        title: 'Demo',
        body: 'See {@link doesNotExist} and ADR-0093 under mosetta-docs/.',
        files: ['src/demo.ts'],
        line: 1,
        sections: [],
        problems: [],
      });
      const problems = index.problems();
      expect(problems.some((p) => /doesNotExist|unknown/i.test(p.message))).toBe(true);
      expect(problems.some((p) => /internal|ADR|mosetta-docs/i.test(p.message))).toBe(true);
    });

    it('F13-T2.2 tools/docs/gather.mjs skips non-tile exports (., ./utils), discovers conditional & wildcard exports, and includes private @mosetta/docs', () => {
      const repoDir = tracker.makeTempDir('pnp-f13-gather-edge-');
      createPalettePackage(path.join(repoDir, 'packages', 'mixed'), {
        name: '@acme/mixed',
        version: '1.0.0',
        exports: {
          '.': './src/index.ts',
          './utils': './src/utils.ts',
          './card': { 'mosetta:component': './src/custom/cardView.tsx' },
          './*': './tiles/*/index.component.tsx',
        },
        mosetta: { title: 'Mixed' },
        fileMap: {
          'src/index.ts': 'export const root = 1;\n',
          'src/utils.ts': 'export const util = () => 2;\n',
          'src/custom/cardView.tsx': componentSource('CardView'),
          'tiles/hero/index.component.tsx': componentSource('HeroWild'),
        },
      });
      createPalettePackage(path.join(repoDir, 'apps', 'docs'), {
        name: '@mosetta/docs',
        version: '0.1.0',
        privateFlag: true,
        exports: { './demo': './tiles/demo/demo.component.tsx' },
        mosetta: { title: 'Docs' },
        fileMap: { 'tiles/demo/demo.component.tsx': componentSource('DocsDemo') },
      });

      const tiles = knownTilesOf(repoDir);
      expect(tiles.has('@acme/mixed/card')).toBe(true);
      expect(tiles.has('@acme/mixed/hero')).toBe(true);
      expect(tiles.has('@mosetta/docs/demo')).toBe(true);
      expect(tiles.has('@acme/mixed/utils')).toBe(false);
      expect(tiles.has('@acme/mixed/index')).toBe(false);
    });

    it('F13-T2.3 Compose & platform tools contain zero legacy ns, legacy manifest, or stale docs name', () => {
      const files = [
        path.join(MOSETTA_ROOT, 'tools', 'docs', 'compose.mjs'),
        path.join(MOSETTA_CLOUD_ROOT, 'tools', 'cabinet', 'compose.mjs'),
        path.join(MOSETTA_CLOUD_ROOT, 'tools', 'landing', 'compose.mjs'),
        path.join(MOSETTA_CLOUD_ROOT, 'tools', 'platform', 'systemProject.mjs'),
        path.join(MOSETTA_CLOUD_ROOT, 'apps', 'landing', 'system-pages.mjs'),
      ];

      for (const filePath of HAS_CLOUD ? files : files.slice(0, 1)) {
        const text = fs.readFileSync(filePath, 'utf8');
        expect(LEGACY_NS_RE.test(text), `${filePath}: legacy ns`).toBe(false);
        expect(LEGACY_MANIFEST_RE.test(text), `${filePath}: legacy manifest`).toBe(false);
        expect(LEGACY_DOCS_SITE_RE.test(text), `${filePath}: stale docs pkg`).toBe(false);
      }

      expect(fs.readFileSync(files[0], 'utf8')).toContain('@mosetta/docs');
      if (HAS_CLOUD) {
        expect(fs.readFileSync(files[1], 'utf8')).toContain('@mosetta/cabinet');
        expect(fs.readFileSync(files[2], 'utf8')).toContain('system-pages.mjs');
        expect(fs.readFileSync(files[4], 'utf8')).toContain('@mosetta/landing');
        expect(fs.readFileSync(files[3], 'utf8')).toContain('@mosetta/editor');
      }
    });

    it('F13-T2.4 prPreview.mjs in both repos runs safely on empty diff without mutating manifests on disk', async () => {
      const outDir = tracker.makeTempDir('pnp-f13-prprev-');
      const mosettaOut = path.join(outDir, 'mosetta-body.md');
      const cloudOut = path.join(outDir, 'cloud-body.md');

      const res1 = await runNodeBin(
        path.join(MOSETTA_ROOT, '.github', 'scripts', 'prPreview.mjs'),
        [],
        { cwd: MOSETTA_ROOT, env: { ...process.env, PR_BASE_SHA: '', PREVIEW_BODY_PATH: mosettaOut } },
      );
      expect(res1.status, res1.stderr || res1.stdout).toBe(0);
      expect(fs.readFileSync(mosettaOut, 'utf8')).toBe('');

      if (HAS_CLOUD) {
        const res2 = await runNodeBin(
          path.join(MOSETTA_CLOUD_ROOT, '.github', 'scripts', 'prPreview.mjs'),
          [],
          { cwd: MOSETTA_CLOUD_ROOT, env: { ...process.env, PR_BASE_SHA: '', PREVIEW_BODY_PATH: cloudOut } },
        );
        expect(res2.status, res2.stderr || res2.stdout).toBe(0);
        expect(fs.readFileSync(cloudOut, 'utf8')).toBe('');
      }

      const skippedBody = renderMosettaComment({
        palettes: [{ name: '@mosetta/docs', root: 'apps/docs' }],
        platformAreas: [],
        hostAreas: [],
        results: new Map([
          ['@mosetta/docs:stage-cf', { status: 'skipped', detail: 'no token' }],
          ['@mosetta/docs:stage-vps', { status: 'error', detail: 'network timeout' }],
        ]),
      });
      expect(skippedBody).toContain('<!-- mosetta-draft-preview -->');
      expect(skippedBody).toContain('Skipped');
      expect(skippedBody).toContain('Failed');
    });

    it('F13-T2.5 deploy/vps/init/entrypoint.mjs applyMigrations & bootstrap.mjs register @mosetta/cabinet in tile_palettes.brand with zero legacy tokens', async () => {
      const migrationsDir = tracker.makeTempDir('pnp-f13-mig-');
      const recorded = [];
      const fetchImpl = async (_input, init = {}) => {
        const body = JSON.parse(String(init.body ?? '{}'));
        for (const req of body.requests ?? []) {
          if (req.type === 'execute') {
            recorded.push({
              sql: String(req.stmt?.sql ?? ''),
              args: (req.stmt?.args ?? []).map((a) => a?.value ?? null),
            });
          }
        }
        return new Response(
          JSON.stringify({
            results: (body.requests ?? []).map((r) => (
              r.type === 'close'
                ? { type: 'ok', response: { type: 'close' } }
                : { type: 'ok', response: { type: 'execute', result: { cols: [], rows: [] } } }
            )),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      };

      await applyMigrations(
        { SQLD_PRIMARY_URL: 'http://127.0.0.1:8080', PLATFORM_DOMAIN: 'mosetta.link' },
        { migrationsDir, fetchImpl },
      );

      const paletteInserts = recorded.filter((q) => q.sql.includes('INSERT') && q.sql.includes('tile_palettes'));
      expect(paletteInserts.length).toBeGreaterThan(0);
      expect(paletteInserts.some((q) => q.args.includes('@mosetta/cabinet'))).toBe(true);
      expect(paletteInserts.some((q) => q.args.includes('cabinet'))).toBe(false);

      for (const rel of ['deploy/vps/init/entrypoint.mjs', 'deploy/vps/bootstrap.mjs']) {
        const text = fs.readFileSync(path.join(MOSETTA_ROOT, rel), 'utf8');
        expect(LEGACY_MANIFEST_RE.test(text), `${rel}: legacy manifest`).toBe(false);
        expect(LEGACY_DOCS_SITE_RE.test(text), `${rel}: stale docs pkg`).toBe(false);
      }
    });

    it('F13-T2.6 deploy/vps/seed.mjs fails loudly on missing canonical modules and skips idempotently when already seeded', async () => {
      const emptySeedDir = tracker.makeTempDir('pnp-f13-empty-seed-');
      const cabDir = tracker.makeTempDir('pnp-f13-empty-cab-');
      const emptySeedFiles = {};
      for (const prefix of ['platform/public', 'platform/private', 'cabinet/public', 'cabinet/private']) {
        for (const [rel, body] of threeTierFiles([])) {
          emptySeedFiles[`${prefix}/${rel}`] = body;
        }
      }
      writeFiles(emptySeedDir, emptySeedFiles);
      const env = {
        S3_ACCESS_KEY_ID: 'vps-access',
        S3_SECRET_ACCESS_KEY: 'vps-secret-key',
        S3_INTERNAL_ENDPOINT: 'http://127.0.0.1:3900',
        SQLD_PRIMARY_URL: 'http://127.0.0.1:8080',
      };

      const failMock = createVpsSeedFetchMock({ alreadySeeded: false });
      await expect(
        seedSystemSiteContent(env, { seedDir: emptySeedDir, cabinetDir: cabDir, force: true, fetchImpl: failMock.fetchImpl }),
      ).rejects.toThrow(/@mosetta\/editor|@mosetta\/ui-kit-react/);

      const seededMock = createVpsSeedFetchMock({ alreadySeeded: true });
      const res = await seedSystemSiteContent(env, {
        seedDir: emptySeedDir,
        cabinetDir: cabDir,
        force: false,
        fetchImpl: seededMock.fetchImpl,
      });
      expect(res).toEqual([]);
      expect(seededMock.s3Puts).toHaveLength(0);
    });
  });
});
