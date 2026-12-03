import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import {
  LEGACY_MANIFEST_NAME,
  LEGACY_MODULES_DIR,
  LEGACY_NS_RE,
  buildPaletteViaCli,
  componentSource,
  createMinimalFrameworkStubs,
  createPalettePackage,
  createTempTracker,
  editorSource,
  eventsSource,
  importBuildApi,
  listFilesRecursive,
  readJson,
  readPrivateModulesManifest,
  readPublicModulesManifest,
  scriptSource,
  serverSource,
  settingsSource,
  stylesSource,
  writeFiles,
  writePnpmLockfile,
} from './helpers/packageNativePalettesHarness.mjs';
import { readThreeTierCatalogFromMemFs } from './helpers/threeTierFixture.mjs';

const tracker = createTempTracker();

afterEach(() => {
  tracker.cleanup();
});

async function buildInMemory(rootDir, {
  mode = 'production',
  cache = null,
  released = null,
  evaluate = null,
  buildConfig = null,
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
    buildConfig: buildConfig ?? api.INERT_BUILD_CONFIG,
    ...(cache ? { cache } : {}),
    ...(evaluate ? { evaluate } : {}),
    ...(released ? { released } : {}),
  });
  return { api, state };
}

describe('Feature 3: package.json#exports & package.json#mosetta discovery', () => {
  describe('Tier 1: Core exports forms, filtering & metadata contract', () => {
    it('discovers Form 1 explicit string exports, adjacent auto-facets, non-tiles dirs, and primary suffix facets', async () => {
      const rootDir = tracker.makeTempDir('pnp-f3-form1-');
      createPalettePackage(rootDir, {
        name: '@acme/form-one',
        version: '1.2.3',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: {
          './card': './tiles/card/card.component.tsx',
          './badge': './src/blocks/badge.component.tsx',
          './boot': './src/boot/boot.script.tsx',
          './webhook': './src/api/webhook.server.ts',
        },
        mosetta: { title: 'Form One Kit' },
        fileMap: {
          'tiles/card/card.component.tsx': componentSource('Card'),
          'tiles/card/card.editor.tsx': editorSource('CardEditor'),
          'tiles/card/card.server.ts': serverSource('saveCard'),
          'tiles/card/card.script.tsx': scriptSource(),
          'tiles/card/card.styles.css': stylesSource('.card-box', 'rgb(1, 2, 3)'),
          'tiles/card/card.settings.ts': settingsSource('cardTitle'),
          'tiles/card/card.events.ts': eventsSource('card_clicked'),
          'src/blocks/badge.component.tsx': componentSource('Badge'),
          'src/boot/boot.script.tsx': scriptSource(),
          'src/api/webhook.server.ts': serverSource('handleHook'),
        },
      });

      const { state } = await buildInMemory(rootDir);
      const pubCatalog = readThreeTierCatalogFromMemFs(state.fs, 'public');
      const privCatalog = readThreeTierCatalogFromMemFs(state.fs, 'private');
      const pubIds = new Set(pubCatalog.map((d) => d.id));
      const privIds = new Set(privCatalog.map((d) => d.id));

      expect(pubIds.has('@acme/form-one@1.2.3/card/component')).toBe(true);
      expect(pubIds.has('@acme/form-one@1.2.3/card/editor')).toBe(true);
      expect(pubIds.has('@acme/form-one@1.2.3/card/script')).toBe(true);
      expect(pubIds.has('@acme/form-one@1.2.3/badge/component')).toBe(true);
      expect(pubIds.has('@acme/form-one@1.2.3/boot/script')).toBe(true);
      expect(state.fs.get('public/@acme/form-one@1.2.3/card/card.styles.css')).toBeTruthy();
      expect(privIds.has('@acme/form-one@1.2.3/card/server')).toBe(true);
      expect(privIds.has('@acme/form-one@1.2.3/webhook/server')).toBe(true);
    }, COLD_BUILD_TIMEOUT);

    it('discovers Form 2 conditional mosetta:* exports with arbitrary filenames without duplicating default', async () => {
      const rootDir = tracker.makeTempDir('pnp-f3-form2-');
      createPalettePackage(rootDir, {
        name: '@acme/form-two',
        version: '0.4.0',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: {
          './post-list': {
            'mosetta:component': './src/postList/view.tsx',
            'mosetta:editor': './src/postList/inspector.tsx',
            'mosetta:server': './src/postList/actions.ts',
            'mosetta:script': './src/postList/boot.ts',
            'mosetta:styles': './src/postList/styles.css',
            'mosetta:settings': './src/postList/schema.ts',
            'mosetta:events': './src/postList/telemetry.ts',
            default: './src/postList/view.tsx',
          },
        },
        mosetta: { title: 'Conditional Exports Kit' },
        fileMap: {
          'src/postList/view.tsx': componentSource('PostList'),
          'src/postList/inspector.tsx': editorSource('PostListInspector'),
          'src/postList/actions.ts': serverSource('fetchPosts'),
          'src/postList/boot.ts': scriptSource(),
          'src/postList/styles.css': stylesSource('.post-list', 'rgb(4, 5, 6)'),
          'src/postList/schema.ts': settingsSource('limit'),
          'src/postList/telemetry.ts': eventsSource('posts_loaded'),
        },
      });

      const { state } = await buildInMemory(rootDir);
      const pubCatalog = readThreeTierCatalogFromMemFs(state.fs, 'public');
      const privCatalog = readThreeTierCatalogFromMemFs(state.fs, 'private');
      const componentEntries = pubCatalog.filter((d) => d.id === '@acme/form-two@0.4.0/post-list/component');

      expect(componentEntries).toHaveLength(1);
      expect(pubCatalog.some((d) => d.id === '@acme/form-two@0.4.0/post-list/editor')).toBe(true);
      expect(pubCatalog.some((d) => d.id === '@acme/form-two@0.4.0/post-list/script')).toBe(true);
      expect(privCatalog.some((d) => d.id === '@acme/form-two@0.4.0/post-list/server')).toBe(true);
      expect(state.fs.get('public/@acme/form-two@0.4.0/post-list/post-list.styles.css')).toBeTruthy();
    }, COLD_BUILD_TIMEOUT);

    it('discovers Form 3 wildcard "./*" exports and gives explicit export precedence without duplicates', async () => {
      const rootDir = tracker.makeTempDir('pnp-f3-form3-');
      createPalettePackage(rootDir, {
        name: '@acme/wildcard-kit',
        version: '0.2.0',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: {
          './hero': './custom/hero.component.tsx',
          './*': './tiles/*/index.component.tsx',
        },
        mosetta: { title: 'Wildcard Kit' },
        fileMap: {
          'custom/hero.component.tsx': componentSource('ExplicitHeroMarker'),
          'tiles/hero/index.component.tsx': componentSource('ShadowedWildcardHero'),
          'tiles/banner/index.component.tsx': componentSource('WildcardBannerMarker'),
          'tiles/footer/index.component.tsx': componentSource('WildcardFooterMarker'),
        },
      });

      const { state } = await buildInMemory(rootDir);
      const pubCatalog = readThreeTierCatalogFromMemFs(state.fs, 'public');
      const heroEntries = pubCatalog.filter((d) => d.id === '@acme/wildcard-kit@0.2.0/hero/component');

      expect(heroEntries).toHaveLength(1);
      const heroJs = state.fs.get('public/@acme/wildcard-kit@0.2.0/hero/hero.component.js');
      expect(heroJs).toContain('ExplicitHeroMarker');
      expect(heroJs).not.toContain('ShadowedWildcardHero');
      expect(pubCatalog.some((d) => d.id === '@acme/wildcard-kit@0.2.0/banner/component')).toBe(true);
      expect(pubCatalog.some((d) => d.id === '@acme/wildcard-kit@0.2.0/footer/component')).toBe(true);
    }, COLD_BUILD_TIMEOUT);

    it('filters non-tile utility exports (".", "./types", "./utils", "./embedded", "./package.json")', async () => {
      const rootDir = tracker.makeTempDir('pnp-f3-nontile-');
      createPalettePackage(rootDir, {
        name: '@acme/mixed-exports',
        version: '1.0.0',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: {
          '.': './src/index.ts',
          './types': './src/types.ts',
          './utils': './src/utils.ts',
          './embedded': './src/embedded.ts',
          './embedded.css': './src/embedded.css',
          './package.json': './package.json',
          './widget': './tiles/widget/widget.component.tsx',
        },
        mosetta: { title: 'Mixed Exports' },
        fileMap: {
          'src/index.ts': 'export const version = 1;\n',
          'src/types.ts': 'export type WidgetProps = { label: string };\n',
          'src/utils.ts': 'export const formatLabel = (s) => s.trim();\n',
          'src/embedded.ts': 'export const mount = () => {};\n',
          'src/embedded.css': '.embedded { display: block; }\n',
          'tiles/widget/widget.component.tsx': componentSource('Widget'),
        },
      });

      const { state } = await buildInMemory(rootDir);
      const pubCatalog = readThreeTierCatalogFromMemFs(state.fs, 'public');
      const tileIds = pubCatalog
        .filter((d) => d.id.startsWith('@acme/mixed-exports@1.0.0/') && d.id.endsWith('/component'))
        .map((d) => d.id);

      expect(tileIds).toEqual(['@acme/mixed-exports@1.0.0/widget/component']);
      expect(pubCatalog.some((d) => /\/(types|utils|embedded|package\.json)\//.test(d.id))).toBe(false);
    }, COLD_BUILD_TIMEOUT);

    it('reads package.json#mosetta metadata (including source fallback to repository) and rejects invalid version or missing telemetryEvents', async () => {
      const rootDir = tracker.makeTempDir('pnp-f3-meta-');
      createPalettePackage(rootDir, {
        name: 'acme-shop',
        version: '2.1.0',
        includeFrameworkStubs: true,
        includeLockfile: true,
        repository: {
          type: 'git',
          url: 'git+https://github.com/acme/shop.git',
          directory: 'packages/shop',
        },
        exports: {
          './hero': './tiles/hero/hero.component.tsx',
        },
        mosetta: {
          title: 'Acme Shop',
          description: 'Storefront blocks',
          icon: './assets/icon.svg',
          cover: './assets/cover.svg',
          base: false,
          internal: false,
          permissions: [{ name: 'acme-shop.manage', title: 'Manage', about: 'Manage shop', target: 'project' }],
          service: { grant: ['@code', 'acme-shop/hero'] },
          workbench: { assistant: 'hero.ask' },
          telemetryEvents: './telemetry/events.ts',
        },
        fileMap: {
          'assets/icon.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>\n',
          'assets/cover.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 2"></svg>\n',
          'telemetry/events.ts': eventsSource('shop_opened'),
          'tiles/hero/hero.component.tsx': componentSource('ShopHero'),
        },
      });

      const outDir = tracker.makeTempDir('pnp-f3-meta-out-');
      const cliOk = await buildPaletteViaCli({ rootDir, outDir });
      expect(cliOk.status, cliOk.stderr).toBe(0);

      const pubCatalog = readPublicModulesManifest(outDir);
      const dist = pubCatalog.find(
        (d) => d.id === 'acme-shop@2.1.0/__palette__/distribution' || d.id === 'acme-shop@2.1.0',
      );
      expect(dist).toBeTruthy();
      expect(dist.title).toBe('Acme Shop');
      expect(dist.description).toBe('Storefront blocks');
      expect(dist.source).toBe('https://github.com/acme/shop/tree/HEAD/packages/shop');
      expect(dist.permissions).toHaveLength(1);
      expect(dist.service).toEqual({ grant: ['@code', 'acme-shop/hero'] });
      expect(dist.workbench).toEqual({ assistant: 'hero.ask' });
      expect(dist.icon).toBeTruthy();
      expect(dist.cover).toBeTruthy();

      const badVerDir = tracker.makeTempDir('pnp-f3-badver-');
      createPalettePackage(badVerDir, {
        name: 'bad-semver',
        version: '1.0.0-alpha.1',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: { './card': './tiles/card/card.component.tsx' },
        mosetta: { title: 'Bad Semver' },
        fileMap: { 'tiles/card/card.component.tsx': componentSource('BadVer') },
      });
      await expect(buildInMemory(badVerDir)).rejects.toThrow(/X\.Y\.Z/);

      const badEventsDir = tracker.makeTempDir('pnp-f3-badevents-');
      createPalettePackage(badEventsDir, {
        name: 'missing-events',
        version: '1.0.0',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: { './card': './tiles/card/card.component.tsx' },
        mosetta: { title: 'Missing Events', telemetryEvents: './telemetry/does-not-exist.ts' },
        fileMap: { 'tiles/card/card.component.tsx': componentSource('MissingEvents') },
      });
      const badEventsOut = tracker.makeTempDir('pnp-f3-badevents-out-');
      const cliFail = await buildPaletteViaCli({ rootDir: badEventsDir, outDir: badEventsOut });
      expect(cliFail.status).not.toBe(0);
    }, COLD_BUILD_TIMEOUT);

    it('rejects forbidden legacy fields (brand, type: "library", libraries, devLibraries, publish, host id)', async () => {
      const forbiddenRootDir = tracker.makeTempDir('pnp-f3-forbidden-');
      createPalettePackage(forbiddenRootDir, {
        name: '@acme/forbidden-fields',
        version: '0.1.0',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: { './card': './tiles/card/card.component.tsx' },
        mosetta: {
          title: 'Forbidden',
          brand: 'legacy-brand',
          type: 'library',
          libraries: ['@acme/other'],
          devLibraries: ['@acme/dev-other'],
          publish: { default: { cabinet: 'https://platform.example.test' } },
          id: 'pal_legacy_id',
        },
        fileMap: { 'tiles/card/card.component.tsx': componentSource('Forbidden') },
      });

      await expect(buildInMemory(forbiddenRootDir)).rejects.toThrow();
    }, COLD_BUILD_TIMEOUT);
  });

  describe('Tier 2: Dependency auto-discovery, devDependencies, assets, WASM tooling & boundary cases', () => {
    it('auto-discovers kits with "mosetta" from dependencies, skips excludeLibraries, and keeps plain npm deps in deps/', async () => {
      const wsDir = tracker.makeTempDir('pnp-f3-autodiscover-');
      const kitADir = path.join(wsDir, 'packages', 'kit-a');
      const kitBDir = path.join(wsDir, 'packages', 'kit-b');
      const plainPkgDir = path.join(wsDir, 'packages', 'plain-util');
      const appDir = path.join(wsDir, 'apps', 'store');

      const stubs = createMinimalFrameworkStubs(wsDir);

      createPalettePackage(kitADir, {
        name: '@acme/kit-a',
        version: '1.0.0',
        dependencies: stubs.dependencyVersions,
        exports: { './banner': './tiles/banner/banner.component.tsx' },
        mosetta: { title: 'Kit A' },
        fileMap: { 'tiles/banner/banner.component.tsx': componentSource('KitABanner') },
      });

      createPalettePackage(kitBDir, {
        name: '@acme/kit-b',
        version: '1.0.0',
        dependencies: stubs.dependencyVersions,
        exports: {
          '.': './src/index.ts',
          './secret': './tiles/secret/secret.component.tsx',
        },
        mosetta: { title: 'Kit B' },
        fileMap: {
          'src/index.ts': 'export const helperValue = "from-kit-b-helper";\n',
          'tiles/secret/secret.component.tsx': componentSource('KitBSecret'),
        },
      });

      writeFiles(plainPkgDir, {
        'package.json': JSON.stringify({
          name: 'plain-util',
          version: '2.0.0',
          type: 'module',
          exports: { '.': './index.js' },
        }, null, 2),
        'index.js': 'export const greetPlain = () => "plain-ok";\n',
      });

      createPalettePackage(appDir, {
        name: '@acme/store',
        version: '0.5.0',
        privateFlag: true,
        dependencies: {
          ...stubs.dependencyVersions,
          '@acme/kit-a': 'workspace:*',
          '@acme/kit-b': 'workspace:*',
          'plain-util': '^2.0.0',
        },
        exports: { './home': './tiles/home/home.component.tsx' },
        mosetta: {
          title: 'Acme Store',
          excludeLibraries: ['@acme/kit-b'],
        },
        fileMap: {
          'tiles/home/home.component.tsx': componentSource('StoreHome', {
            depImport: "import { helperValue } from '@acme/kit-b';\nimport { greetPlain } from 'plain-util';",
            depExpr: '[helperValue, greetPlain()]',
          }),
        },
      });

      writePnpmLockfile(wsDir, {
        importers: {
          'apps/store': {
            dependencies: {
              ...stubs.linkedPackages,
              '@acme/kit-a': kitADir,
              '@acme/kit-b': kitBDir,
              'plain-util': plainPkgDir,
            },
          },
          'packages/kit-a': { dependencies: stubs.linkedPackages },
          'packages/kit-b': { dependencies: stubs.linkedPackages },
        },
      });

      const { state } = await buildInMemory(appDir, { mode: 'production' });
      const pubCatalog = readThreeTierCatalogFromMemFs(state.fs, 'public');
      const ids = new Set(pubCatalog.map((d) => d.id));

      expect(ids.has('@acme/store@0.5.0/home/component')).toBe(true);
      expect(ids.has('@acme/kit-a@1.0.0/banner/component')).toBe(true);
      expect(ids.has('@acme/kit-b@1.0.0/secret/component')).toBe(false);
      expect(ids.has('deps/plain-util@2.0.0')).toBe(true);
      expect(pubCatalog.some((d) => d.id === 'plain-util@2.0.0')).toBe(false);
    }, COLD_BUILD_TIMEOUT);

    it('discovers devDependencies kits in development mode and rejects product imports from devDependencies in production', async () => {
      const wsDir = tracker.makeTempDir('pnp-f3-devdep-');
      const devKitDir = path.join(wsDir, 'packages', 'dev-kit');
      const appDir = path.join(wsDir, 'apps', 'app');
      const stubs = createMinimalFrameworkStubs(wsDir);

      createPalettePackage(devKitDir, {
        name: '@acme/dev-kit',
        version: '0.3.0',
        dependencies: stubs.dependencyVersions,
        exports: {
          '.': './src/index.ts',
          './inspector': './tiles/inspector/inspector.component.tsx',
        },
        mosetta: { title: 'Dev Kit' },
        fileMap: {
          'src/index.ts': 'export const devHelper = 42;\n',
          'tiles/inspector/inspector.component.tsx': componentSource('DevInspector'),
        },
      });

      createPalettePackage(appDir, {
        name: '@acme/dev-policy-app',
        version: '0.1.0',
        dependencies: stubs.dependencyVersions,
        devDependencies: {
          '@acme/dev-kit': 'workspace:*',
        },
        exports: { './main': './tiles/main/main.component.tsx' },
        mosetta: { title: 'Dev Policy App' },
        fileMap: {
          'tiles/main/main.component.tsx': componentSource('Main'),
        },
      });

      writePnpmLockfile(wsDir, {
        importers: {
          'apps/app': {
            dependencies: stubs.linkedPackages,
            devDependencies: { '@acme/dev-kit': devKitDir },
          },
          'packages/dev-kit': { dependencies: stubs.linkedPackages },
        },
      });

      const devResult = await buildInMemory(appDir, { mode: 'development' });
      const devIds = new Set(readThreeTierCatalogFromMemFs(devResult.state.fs, 'public').map((d) => d.id));
      expect(devIds.has('@acme/dev-kit@0.3.0/inspector/component')).toBe(true);

      const prodWithoutImport = await buildInMemory(appDir, { mode: 'production' });
      const prodIds = new Set(readThreeTierCatalogFromMemFs(prodWithoutImport.state.fs, 'public').map((d) => d.id));
      expect(prodIds.has('@acme/dev-kit@0.3.0/inspector/component')).toBe(false);

      // Now import @acme/dev-kit from product code: prod build MUST reject with DEV_DEPENDENCY.
      writeFiles(appDir, {
        'tiles/main/main.component.tsx': componentSource('Main', {
          depImport: "import { devHelper } from '@acme/dev-kit';",
          depExpr: 'devHelper',
        }),
      });
      let devDepErr = null;
      try {
        await buildInMemory(appDir, { mode: 'production' });
      } catch (err) {
        devDepErr = err;
      }
      expect(devDepErr).toBeTruthy();
      const hasDevDepCode = devDepErr?.code === 'DEV_DEPENDENCY'
        || (Array.isArray(devDepErr?.errors) && devDepErr.errors.some((e) => e?.detail?.code === 'DEV_DEPENDENCY'));
      expect(hasDevDepCode).toBe(true);
      expect(devDepErr?.message).toMatch(/devDependencies/i);
    }, COLD_BUILD_TIMEOUT);

    it('bundles custom assets declared in package.json#mosetta.assetExtensions without legacy manifest', async () => {
      const rootDir = tracker.makeTempDir('pnp-f3-assets-');
      createPalettePackage(rootDir, {
        name: '@acme/custom-assets',
        version: '0.1.0',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: { './note': './tiles/note/note.component.tsx' },
        mosetta: {
          title: 'Custom Assets',
          assetExtensions: ['.txt'],
        },
        fileMap: {
          'tiles/note/info.txt': 'custom-txt-payload\n',
          'tiles/note/note.component.tsx': componentSource('NoteTile', { assetImport: './info.txt' }),
        },
      });

      const { state } = await buildInMemory(rootDir, { mode: 'production' });
      expect(fs.existsSync(path.join(rootDir, LEGACY_MANIFEST_NAME))).toBe(false);
      const emittedAssetKey = [...state.fs.files.keys()].find(
        (k) => k.startsWith('public/@acme/custom-assets@0.1.0/note/') && k.endsWith('.txt'),
      );
      expect(emittedAssetKey).toBeTruthy();
      expect(state.fs.get(emittedAssetKey).toString()).toContain('custom-txt-payload');
    }, COLD_BUILD_TIMEOUT);

    it('isolates package.json#mosetta.buildConfigWasm + mosetta.build.mjs in scanToolingCatalog from product closure', async () => {
      const wsDir = tracker.makeTempDir('pnp-f3-wasm-tooling-');
      const wasmToolDir = path.join(wsDir, 'packages', 'wasm-tool');
      const appDir = path.join(wsDir, 'apps', 'wasm-app');
      const stubs = createMinimalFrameworkStubs(wsDir);

      writeFiles(wasmToolDir, {
        'package.json': JSON.stringify({
          name: '@acme/fake-wasm-tool',
          version: '1.0.0',
          type: 'module',
          exports: { './tool.wasm': './tool.wasm' },
        }, null, 2),
        'tool.wasm': Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
      });

      createPalettePackage(appDir, {
        name: '@acme/wasm-app',
        version: '0.1.0',
        dependencies: stubs.dependencyVersions,
        devDependencies: { '@acme/fake-wasm-tool': '^1.0.0' },
        exports: { './hello': './tiles/hello/hello.component.tsx' },
        mosetta: {
          title: 'Wasm Tooling App',
          buildConfigWasm: { tool: '@acme/fake-wasm-tool/tool.wasm' },
        },
        fileMap: {
          'mosetta.build.mjs': 'export default { plugins: () => [] };\n',
          'tiles/hello/hello.component.tsx': componentSource('HelloWasm'),
        },
      });

      writePnpmLockfile(wsDir, {
        importers: {
          'apps/wasm-app': {
            dependencies: stubs.linkedPackages,
            devDependencies: { '@acme/fake-wasm-tool': wasmToolDir },
          },
        },
      });

      const api = await importBuildApi();
      const fileSystem = new api.NodeFileSystem();
      const frameworkDir = api.frameworkDirOf(fileSystem);

      const toolingCatalog = api.scanToolingCatalog({ fileSystem, root: appDir, frameworkDir });
      const toolingResolver = new api.PackagesResolver({ fileSystem, catalog: toolingCatalog });
      expect(toolingResolver.resolve('@acme/fake-wasm-tool/tool.wasm', appDir))
        .toBe(path.join(wasmToolDir, 'tool.wasm'));

      const prodCatalog = api.scanCatalog({ fileSystem, root: appDir, frameworkDir, includeDev: false });
      const prodResolver = new api.PackagesResolver({ fileSystem, catalog: prodCatalog });
      expect(() => prodResolver.resolve('@acme/fake-wasm-tool/tool.wasm', appDir)).toThrow();
    }, COLD_BUILD_TIMEOUT);

    it('handles nested multi-level tile paths ("./forms/button") and fails loudly on missing export target files', async () => {
      const rootDir = tracker.makeTempDir('pnp-f3-nested-');
      createPalettePackage(rootDir, {
        name: '@acme/nested-kit',
        version: '1.4.2',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: {
          './forms/button': './src/forms/button.component.tsx',
        },
        mosetta: { title: 'Nested Kit' },
        fileMap: {
          'src/forms/button.component.tsx': componentSource('NestedButton'),
        },
      });

      const { state } = await buildInMemory(rootDir);
      const pubCatalog = readThreeTierCatalogFromMemFs(state.fs, 'public');
      expect(pubCatalog.some((d) => d.id === '@acme/nested-kit@1.4.2/forms/button/component')).toBe(true);

      const brokenDir = tracker.makeTempDir('pnp-f3-missing-target-');
      createPalettePackage(brokenDir, {
        name: '@acme/broken-export',
        version: '0.1.0',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: {
          './missing': './tiles/missing/missing.component.tsx',
        },
        mosetta: { title: 'Broken Export' },
        fileMap: {},
      });
      await expect(buildInMemory(brokenDir)).rejects.toThrow();
    }, COLD_BUILD_TIMEOUT);
  });
});

describe('Feature 4 (Emission): Build artifact emission under <pkg>@<ver>/<tile>/<facet> and deps/', () => {
  describe('Tier 1: Core public, private, script, deps, and distribution/prefab artifacts', () => {
    it('emits passive factory <tileBase>.component.js, <tileBase>.component.json, <tileBase>.styles.css, and private <tileBase>.component.js.map without sourceMappingURL in public JS', async () => {
      const rootDir = tracker.makeTempDir('pnp-f4-client-');
      createPalettePackage(rootDir, {
        name: '@acme/ui',
        version: '1.0.0',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: { './card': './tiles/card/card.component.tsx' },
        mosetta: { title: 'UI Kit' },
        fileMap: {
          'tiles/card/card.component.tsx': componentSource('UiCard', { cssImport: './card.styles.css' }),
          'tiles/card/card.styles.css': stylesSource('.ui-card', 'rgb(12, 34, 56)'),
        },
      });

      const { state } = await buildInMemory(rootDir, { mode: 'production' });
      const jsPath = 'public/@acme/ui@1.0.0/card/card.component.js';
      const jsonPath = 'public/@acme/ui@1.0.0/card/card.component.json';
      const cssPath = 'public/@acme/ui@1.0.0/card/card.styles.css';
      const mapPath = 'private/@acme/ui@1.0.0/card/card.component.js.map';

      const js = state.fs.get(jsPath);
      expect(js).toBeTruthy();
      expect(js).toContain('globalThis.__mosetta__');
      expect(js).toContain('"@acme/ui@1.0.0/card/component"');
      expect(js).not.toContain('sourceMappingURL');
      expect(state.fs.get(mapPath)).toBeTruthy();
      expect(state.fs.get(cssPath)).toBeTruthy();

      const descriptor = JSON.parse(state.fs.get(jsonPath));
      expect(descriptor.id).toBe('@acme/ui@1.0.0/card/component');
      expect(descriptor.integrity).toMatch(/^sha256-/);
      expect(Array.isArray(descriptor.dependencies)).toBe(true);
      expect(descriptor.assets).toContain('card.styles.css');
    }, COLD_BUILD_TIMEOUT);

    it('emits script facet at public/<pkg>@<ver>/<tile>/<tileBase>.script.js with co-located loader.js and no root loader/system.js', async () => {
      const rootDir = tracker.makeTempDir('pnp-f4-script-');
      createPalettePackage(rootDir, {
        name: '@acme/script-app',
        version: '0.2.0',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: { './main': './tiles/main/main.component.tsx' },
        mosetta: { title: 'Script App' },
        fileMap: {
          'tiles/main/main.component.tsx': componentSource('ScriptMain'),
          'tiles/main/main.script.tsx': scriptSource(),
        },
      });

      const { state } = await buildInMemory(rootDir, { mode: 'production' });
      expect(state.fs.get('public/@acme/script-app@0.2.0/main/main.script.js')).toBeTruthy();
      expect(state.fs.get('public/@acme/script-app@0.2.0/main/loader.js')).toBeTruthy();
      expect(state.fs.get('public/loader.js')).toBeUndefined();
      expect(state.fs.get('public/system.js')).toBeUndefined();
      expect(state.fs.get('public/bootstrap.js')).toBeUndefined();
    }, COLD_BUILD_TIMEOUT);

    it('emits server facet monolith at private/<pkg>@<ver>/<tile>/<tileBase>.server.mjs and descriptor in private three-tier catalog only', async () => {
      const rootDir = tracker.makeTempDir('pnp-f4-server-');
      createPalettePackage(rootDir, {
        name: '@acme/server-app',
        version: '0.3.0',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: { './api': './tiles/api/api.server.ts' },
        mosetta: { title: 'Server App' },
        fileMap: {
          'tiles/api/api.server.ts': serverSource('submitOrder'),
        },
      });

      const { state } = await buildInMemory(rootDir, { mode: 'production' });
      const serverKeys = [...state.fs.files.keys()];
      expect(state.fs.get('private/@acme/server-app@0.3.0/api/api.server.mjs')).toBeTruthy();
      expect(serverKeys.some((k) => k.startsWith('public/') && /(?:^|\/)(?:[^/]+\.)?server\.(?:mjs(?:\.map)?|js(?:\.map)?|json)$/.test(k))).toBe(false);

      const privCatalog = readThreeTierCatalogFromMemFs(state.fs, 'private');
      const pubCatalog = readThreeTierCatalogFromMemFs(state.fs, 'public');
      expect(privCatalog.some((d) => d.id === '@acme/server-app@0.3.0/api/server')).toBe(true);
      expect(pubCatalog.some((d) => d.id === '@acme/server-app@0.3.0/api/server')).toBe(false);
    }, COLD_BUILD_TIMEOUT);

    it('emits npm root and subpath dependencies under public/deps/<spec>@<ver>/... with descriptors in public three-tier catalog', async () => {
      const rootDir = tracker.makeTempDir('pnp-f4-deps-');
      const helperDir = path.join(rootDir, 'vendor', 'helper-pkg');
      const stubs = createMinimalFrameworkStubs(rootDir);

      writeFiles(helperDir, {
        'package.json': JSON.stringify({
          name: 'helper-pkg',
          version: '3.1.0',
          type: 'module',
          exports: {
            '.': './index.js',
            './format': './format.js',
          },
        }, null, 2),
        'index.js': 'export const helperRoot = () => "root";\n',
        'format.js': 'export const formatText = (v) => String(v).toUpperCase();\n',
      });

      createPalettePackage(rootDir, {
        name: '@acme/dep-consumer',
        version: '0.1.0',
        dependencies: {
          ...stubs.dependencyVersions,
          'helper-pkg': '^3.1.0',
        },
        linkedDependencies: {
          ...stubs.linkedPackages,
          'helper-pkg': helperDir,
        },
        includeLockfile: true,
        exports: { './tile': './tiles/tile/tile.component.tsx' },
        mosetta: { title: 'Dep Consumer' },
        fileMap: {
          'tiles/tile/tile.component.tsx': componentSource('DepTile', {
            depImport: "import { helperRoot } from 'helper-pkg';\nimport { formatText } from 'helper-pkg/format';",
            depExpr: "[helperRoot(), formatText('a')]",
          }),
        },
      });

      const { state } = await buildInMemory(rootDir, { mode: 'production' });
      expect(state.fs.get('public/deps/helper-pkg@3.1.0/helper-pkg@3.1.0.js')).toBeTruthy();
      expect(state.fs.get('public/deps/helper-pkg@3.1.0/format.js')).toBeTruthy();
      expect(state.fs.get('public/deps/react@19.2.0/jsx-runtime.js')).toBeTruthy();

      const pubCatalog = readThreeTierCatalogFromMemFs(state.fs, 'public');
      expect(pubCatalog.some((d) => d.id === 'deps/helper-pkg@3.1.0')).toBe(true);
      expect(pubCatalog.some((d) => d.id === 'deps/helper-pkg@3.1.0/format')).toBe(true);
      expect(pubCatalog.some((d) => d.id === 'deps/react@19.2.0/jsx-runtime')).toBe(true);
    }, COLD_BUILD_TIMEOUT);

    it('emits distribution <pkg>@<ver>, co-located doc/icon/assets, and library prefab with <pkg>@<ver>/<tile> blueprint refs', async () => {
      const wsDir = tracker.makeTempDir('pnp-f4-dist-prefab-');
      const kitDir = path.join(wsDir, 'packages', 'ui-kit');
      const appDir = path.join(wsDir, 'apps', 'site');
      const stubs = createMinimalFrameworkStubs(wsDir);

      createPalettePackage(kitDir, {
        name: '@acme/ui-kit',
        version: '0.9.0',
        dependencies: stubs.dependencyVersions,
        exports: { './heading': './tiles/heading/heading.component.tsx' },
        mosetta: {
          title: 'Acme UI Kit',
          icon: './assets/kit-icon.svg',
        },
        fileMap: {
          'assets/kit-icon.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"></svg>\n',
          'tiles/heading/heading.icon.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"></svg>\n',
          'tiles/heading/heading.component.tsx': componentSource('Heading', {
            docComment: '/**\n * @doc Heading tile\n *\n * Displays a heading block.\n */',
          }),
          'prefabs/heroCard/prefab.json': JSON.stringify({ live: 1, type: 'unit' }, null, 2),
          'prefabs/heroCard/versions/1.json': JSON.stringify({
            root: {
              reference: '@acme/ui-kit@0.1.0/heading',
              settings: {},
              children: [],
            },
          }, null, 2),
        },
      });

      createPalettePackage(appDir, {
        name: '@acme/site',
        version: '1.0.0',
        dependencies: {
          ...stubs.dependencyVersions,
          '@acme/ui-kit': 'workspace:*',
        },
        exports: { './page': './tiles/page/page.component.tsx' },
        mosetta: { title: 'Site' },
        fileMap: {
          'tiles/page/page.component.tsx': componentSource('SitePage'),
        },
      });

      writePnpmLockfile(wsDir, {
        importers: {
          'apps/site': {
            dependencies: { ...stubs.linkedPackages, '@acme/ui-kit': kitDir },
          },
          'packages/ui-kit': { dependencies: stubs.linkedPackages },
        },
      });

      const { state } = await buildInMemory(appDir, { mode: 'production' });
      const pubCatalog = readThreeTierCatalogFromMemFs(state.fs, 'public');
      const kitDist = pubCatalog.find(
        (d) => d.id === '@acme/ui-kit@0.9.0/__palette__/distribution' || d.id === '@acme/ui-kit@0.9.0',
      );
      expect(kitDist).toBeTruthy();
      expect(kitDist.doc).toBeTruthy();
      expect(state.fs.get(`public/@acme/ui-kit@0.9.0/${kitDist.doc}`)).toBeTruthy();

      const headingDesc = pubCatalog.find((d) => d.id === '@acme/ui-kit@0.9.0/heading/component');
      expect(headingDesc?.doc).toBeTruthy();
      expect(headingDesc?.icon).toBeTruthy();
      expect(state.fs.get(`public/@acme/ui-kit@0.9.0/heading/${headingDesc.doc}`)).toBeTruthy();
      expect(state.fs.get(`public/@acme/ui-kit@0.9.0/heading/${headingDesc.icon}`)).toBeTruthy();

      const prefabRaw = state.fs.get('public/prefabs/@acme/ui-kit/heroCard.json');
      expect(prefabRaw).toBeTruthy();
      const prefab = JSON.parse(prefabRaw);
      expect(prefab.root.reference).toBe('@acme/ui-kit@0.9.0/heading');
      expect(pubCatalog.some((d) => d.id === '@acme/ui-kit@0.9.0/heroCard/prefab' || d.id === '@acme/ui-kit@live/heroCard/prefab')).toBe(true);
    }, COLD_BUILD_TIMEOUT);
  });

  describe('Tier 2: Nested paths, shared CSS deps, released skipping, determinism & CLI parity', () => {
    it('preserves nested tile path hierarchy under public/<pkg>@<ver>/<nested>/ and private/<pkg>@<ver>/<nested>/', async () => {
      const rootDir = tracker.makeTempDir('pnp-f4-nested-');
      createPalettePackage(rootDir, {
        name: '@acme/widgets',
        version: '1.2.3',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: {
          './forms/button': {
            'mosetta:component': './src/forms/button.component.tsx',
            'mosetta:server': './src/forms/button.server.ts',
            'mosetta:styles': './src/forms/button.styles.css',
          },
        },
        mosetta: { title: 'Widgets' },
        fileMap: {
          'src/forms/button.component.tsx': componentSource('FormButton'),
          'src/forms/button.server.ts': serverSource('submitButton'),
          'src/forms/button.styles.css': stylesSource('.btn', 'rgb(0, 128, 255)'),
        },
      });

      const { state } = await buildInMemory(rootDir, { mode: 'production' });
      expect(state.fs.get('public/@acme/widgets@1.2.3/forms/button/button.component.js')).toBeTruthy();
      expect(state.fs.get('public/@acme/widgets@1.2.3/forms/button/button.styles.css')).toBeTruthy();
      expect(state.fs.get('private/@acme/widgets@1.2.3/forms/button/button.server.mjs')).toBeTruthy();
    }, COLD_BUILD_TIMEOUT);

    it('partitions foreign npm CSS imports into shared deps/ CSS entities in public three-tier catalog', async () => {
      const rootDir = tracker.makeTempDir('pnp-f4-sharedcss-');
      const cssLibDir = path.join(rootDir, 'vendor', 'design-tokens');
      const stubs = createMinimalFrameworkStubs(rootDir);

      writeFiles(cssLibDir, {
        'package.json': JSON.stringify({
          name: '@acme/design-tokens',
          version: '2.0.0',
          exports: { './base.css': './base.css' },
        }, null, 2),
        'base.css': '.tokens-root { --gap: 8px; }\n',
      });

      createPalettePackage(rootDir, {
        name: '@acme/themed-app',
        version: '0.1.0',
        dependencies: {
          ...stubs.dependencyVersions,
          '@acme/design-tokens': '^2.0.0',
        },
        linkedDependencies: {
          ...stubs.linkedPackages,
          '@acme/design-tokens': cssLibDir,
        },
        includeLockfile: true,
        exports: {
          './alpha': './tiles/alpha/alpha.component.tsx',
          './beta': './tiles/beta/beta.component.tsx',
        },
        mosetta: { title: 'Themed App' },
        fileMap: {
          'tiles/alpha/alpha.component.tsx': componentSource('Alpha', { cssImport: '@acme/design-tokens/base.css' }),
          'tiles/beta/beta.component.tsx': componentSource('Beta', { cssImport: '@acme/design-tokens/base.css' }),
        },
      });

      const { state } = await buildInMemory(rootDir, { mode: 'production' });
      const pubCatalog = readThreeTierCatalogFromMemFs(state.fs, 'public');
      const cssEntities = pubCatalog.filter((d) => d.reference?.type === 'css' && d.id.startsWith('deps/@acme/design-tokens@2.0.0'));

      expect(cssEntities).toHaveLength(1);
      const cssId = cssEntities[0].id;
      const cssAsset = cssEntities[0].assets?.find((a) => a.endsWith('.css'));
      expect(cssAsset).toBeTruthy();
      const alphaDesc = pubCatalog.find((d) => d.id === '@acme/themed-app@0.1.0/alpha/component');
      const betaDesc = pubCatalog.find((d) => d.id === '@acme/themed-app@0.1.0/beta/component');
      expect(alphaDesc.dependencies).toContain(cssId);
      expect(betaDesc.dependencies).toContain(cssId);

      const emittedCss = state.fs.get(`public/${cssId}/${cssAsset}`)
        ?? state.fs.get(`public/${cssId}.css`)
        ?? state.fs.get(`public/${cssId}`);
      expect(emittedCss).toContain('.tokens-root');
    }, COLD_BUILD_TIMEOUT);

    it('skips rebuilding released library <pkg>@<ver> tiles while still building the root app', async () => {
      const wsDir = tracker.makeTempDir('pnp-f4-released-');
      const kitDir = path.join(wsDir, 'packages', 'released-kit');
      const appDir = path.join(wsDir, 'apps', 'consumer-app');
      const stubs = createMinimalFrameworkStubs(wsDir);

      createPalettePackage(kitDir, {
        name: '@acme/released-kit',
        version: '0.1.0',
        dependencies: stubs.dependencyVersions,
        exports: { './tile': './tiles/tile/tile.component.tsx' },
        mosetta: { title: 'Released Kit' },
        fileMap: { 'tiles/tile/tile.component.tsx': componentSource('ReleasedTile') },
      });

      createPalettePackage(appDir, {
        name: '@acme/consumer-app',
        version: '0.2.0',
        dependencies: {
          ...stubs.dependencyVersions,
          '@acme/released-kit': 'workspace:*',
        },
        exports: { './home': './tiles/home/home.component.tsx' },
        mosetta: { title: 'Consumer App' },
        fileMap: { 'tiles/home/home.component.tsx': componentSource('ConsumerHome') },
      });

      writePnpmLockfile(wsDir, {
        importers: {
          'apps/consumer-app': {
            dependencies: { ...stubs.linkedPackages, '@acme/released-kit': kitDir },
          },
          'packages/released-kit': { dependencies: stubs.linkedPackages },
        },
      });

      const released = new Set([
        '@acme/released-kit@0.1.0/__palette__/distribution',
        '@acme/released-kit@0.1.0',
      ]);
      const { state } = await buildInMemory(appDir, { mode: 'production', released });

      expect(state.fs.get('public/@acme/consumer-app@0.2.0/home/home.component.js')).toBeTruthy();
      expect(state.fs.get('public/@acme/released-kit@0.1.0/tile/tile.component.js')).toBeUndefined();
    }, COLD_BUILD_TIMEOUT);

    it('produces deterministic output across rebuilds and ArtifactCache epochs with zero legacy markers or modules dir', async () => {
      const rootDir = tracker.makeTempDir('pnp-f4-determinism-');
      createPalettePackage(rootDir, {
        name: '@acme/deterministic',
        version: '1.0.1',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: {
          './one': './tiles/one/one.component.tsx',
          './two': './tiles/two/two.component.tsx',
        },
        mosetta: { title: 'Deterministic' },
        fileMap: {
          'tiles/one/one.component.tsx': componentSource('One'),
          'tiles/two/two.component.tsx': componentSource('Two'),
        },
      });

      const api = await importBuildApi();
      const cache = new api.ArtifactCache(new api.NodeFileSystem());
      const first = await buildInMemory(rootDir, { mode: 'development', cache });
      const second = await buildInMemory(rootDir, { mode: 'development', cache });

      expect(first.state.fs.get('public/index.json')).toBe(second.state.fs.get('public/index.json'));
      expect(first.state.fs.get('public/@acme/deterministic@1.0.1/manifest.json'))
        .toBe(second.state.fs.get('public/@acme/deterministic@1.0.1/manifest.json'));
      expect(first.state.fs.get('public/deps/index.json')).toBe(second.state.fs.get('public/deps/index.json'));
      const keys = [...second.state.fs.files.keys()];
      expect(keys.some((k) => k.startsWith(`public/${LEGACY_MODULES_DIR}/`))).toBe(false);
      expect(keys.some((k) => LEGACY_NS_RE.test(k))).toBe(false);
      expect(LEGACY_NS_RE.test(second.state.fs.get('public/index.json'))).toBe(false);
      expect(LEGACY_NS_RE.test(second.state.fs.get('public/@acme/deterministic@1.0.1/manifest.json'))).toBe(false);
    }, COLD_BUILD_TIMEOUT);

    it('emits public/<pkg>@<ver>/..., public/deps/..., private/<pkg>@<ver>/..., and valid HTML via opaque-box CLI mosetta build', async () => {
      const rootDir = tracker.makeTempDir('pnp-f4-cli-');
      const outDir = tracker.makeTempDir('pnp-f4-cli-out-');

      createPalettePackage(rootDir, {
        name: '@acme/cli-e2e',
        version: '0.7.0',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: {
          './main': './tiles/main/main.component.tsx',
          './api': './tiles/api/api.server.ts',
        },
        mosetta: { title: 'CLI E2E Palette' },
        fileMap: {
          'tiles/main/main.component.tsx': componentSource('CliMain', { cssImport: './main.styles.css' }),
          'tiles/main/main.script.tsx': scriptSource(),
          'tiles/main/main.styles.css': stylesSource('.cli-main', 'rgb(9, 8, 7)'),
          'tiles/api/api.server.ts': serverSource('cliPing'),
          'pages/home/page.json': JSON.stringify({ live: 1 }, null, 2),
          'pages/home/versions/1.json': JSON.stringify({
            id: 'home',
            pattern: '/',
            title: 'Home',
            reference: '@acme/cli-e2e@0.7.0/main',
            settings: {},
            children: [],
          }, null, 2),
        },
      });

      const res = await buildPaletteViaCli({ rootDir, outDir });
      expect(res.status, res.stderr).toBe(0);

      const emittedFiles = listFilesRecursive(outDir);
      expect(emittedFiles.some((f) => f.startsWith(`public/${LEGACY_MODULES_DIR}/`))).toBe(false);
      expect(emittedFiles.some((f) => f.startsWith(`private/${LEGACY_MODULES_DIR}/`))).toBe(false);
      expect(emittedFiles).toContain('public/@acme/cli-e2e@0.7.0/main/main.component.js');
      expect(emittedFiles).toContain('public/@acme/cli-e2e@0.7.0/main/main.script.js');
      expect(emittedFiles).toContain('public/@acme/cli-e2e@0.7.0/main/loader.js');
      expect(emittedFiles).toContain('public/@acme/cli-e2e@0.7.0/main/main.styles.css');
      expect(emittedFiles).toContain('private/@acme/cli-e2e@0.7.0/api/api.server.mjs');
      expect(emittedFiles.some((f) => f.startsWith('public/deps/'))).toBe(true);

      const html = fs.readFileSync(path.join(outDir, 'public', 'home.html'), 'utf8');
      expect(html).toContain('@acme/cli-e2e@0.7.0/main/loader.js');
      expect(html).toContain('@acme/cli-e2e@0.7.0/main/main.script.js');
      expect(html).toContain('@acme/cli-e2e@0.7.0/main/main.styles.css');
      expect(LEGACY_NS_RE.test(html)).toBe(false);

      const pubCatalog = readPublicModulesManifest(outDir);
      const privCatalog = readPrivateModulesManifest(outDir);
      expect(pubCatalog.some((d) => d.id === '@acme/cli-e2e@0.7.0/main/component')).toBe(true);
      expect(privCatalog.some((d) => d.id === '@acme/cli-e2e@0.7.0/api/server')).toBe(true);
      expect(readJson(path.join(outDir, 'public', '@acme/cli-e2e@0.7.0/main/main.component.json')).integrity)
        .toMatch(/^sha256-/);
    }, COLD_BUILD_TIMEOUT);
  });
});
