import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';
import * as coreNaming from '@mosetta/core/naming';
import { DocIndex, tileDocHref, tileDocModule } from '@mosetta/build/docs';
import { DefaultRootComponent, NODE_ID_ATTRIBUTE, parseReference, tileScopeClass } from '@mosetta/react/internal';
import * as runtimeNaming from '@mosetta/runtime/naming';
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import {
  LEGACY_MODULES_DIR,
  LEGACY_NS_MARKER,
  MOSETTA_ROOT,
  componentSource,
  createMinimalFrameworkStubs,
  createPalettePackage,
  createTempTracker,
  importBuildApi,
  readJson,
  stylesSource,
  writeFiles,
  writePnpmLockfile,
} from './helpers/packageNativePalettesHarness.mjs';

const tracker = createTempTracker();

afterEach(() => {
  tracker.cleanup();
});

const R_DIR = fs.realpathSync(path.join(MOSETTA_ROOT, 'packages', 'integration-tests', 'node_modules'));
const REACT_ALIAS = {
  'react/jsx-runtime': path.join(R_DIR, 'react', 'jsx-runtime.js'),
  'react-dom/client': path.join(R_DIR, 'react-dom', 'client.js'),
  'react-dom': path.join(R_DIR, 'react-dom'),
  react: path.join(R_DIR, 'react'),
  scheduler: path.join(R_DIR, 'scheduler'),
};

async function importRuntimeLoader() {
  return import('@mosetta/runtime/loader');
}

async function importRuntimeResolver() {
  return import('@mosetta/runtime/resolver');
}

async function importRuntimeBootstrap() {
  return import('@mosetta/runtime/bootstrap');
}

async function importRuntimeTileLoader() {
  return import('@mosetta/runtime/tile-loader');
}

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

function makeDocModule(address, owner, slug, title, sections = [], body = '') {
  return {
    kind: 'tile',
    owner,
    slug,
    name: path.posix.basename(slug),
    address,
    title,
    summary: title,
    body,
    line: 1,
    sections: sections.map((sec, idx) => ({
      kind: 'topic',
      title: sec.title,
      anchor: sec.anchor,
      body: sec.body ?? '',
      file: `${slug}.component.tsx`,
      line: 10 + idx,
    })),
    files: [`${slug}.component.tsx`],
    problems: [],
  };
}

function createFakeCatalogFetch(descriptorsByUrl) {
  return (url) => {
    const key = String(url);
    const body = descriptorsByUrl.get(key);
    if (!body) {
      return Promise.resolve(new Response('Not Found', { status: 404 }));
    }
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
  };
}

function makeBootDom(envelope, url = 'https://host.test/page') {
  const html = `<!doctype html><html><head></head><body><script id="pageContent" type="application/json">${JSON.stringify(envelope)}</script><div id="root"></div></body></html>`;
  return new JSDOM(html, { url, pretendToBeVisual: true });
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

describe('Feature 2: Canonical naming parser & serializer (@mosetta/core/naming & @mosetta/runtime/naming)', () => {
  describe('Tier 1: Core canonical formats, re-exports & round-trips', () => {
    it('re-exports every @mosetta/core/naming symbol identically from @mosetta/runtime/naming and drops legacy helpers', () => {
      const coreKeys = Object.keys(coreNaming).sort();
      const runtimeKeys = Object.keys(runtimeNaming).sort();
      expect(runtimeKeys).toEqual(coreKeys);

      for (const key of coreKeys) {
        expect(runtimeNaming[key]).toBe(coreNaming[key]);
      }

      const legacyNames = [
        'dependencyFullId',
        'normalizeSpecifier',
        'normalizeVersion',
        'parseDependencyFullId',
        'isDependencyFullId',
      ];
      for (const name of legacyNames) {
        expect(name in coreNaming).toBe(false);
        expect(name in runtimeNaming).toBe(false);
      }
    });

    it('parses and validates scoped and unscoped npm package names and resolves packageOfId', () => {
      expect(runtimeNaming.parsePackageName('@mosetta/blog-kit')).toEqual({
        scope: '@mosetta',
        name: 'blog-kit',
        full: '@mosetta/blog-kit',
      });
      expect(runtimeNaming.parsePackageName('@acme/pkg.v2_test')).toEqual({
        scope: '@acme',
        name: 'pkg.v2_test',
        full: '@acme/pkg.v2_test',
      });
      expect(runtimeNaming.parsePackageName('playground')).toEqual({
        scope: null,
        name: 'playground',
        full: 'playground',
      });
      expect(runtimeNaming.parsePackageName('create-mosetta')).toEqual({
        scope: null,
        name: 'create-mosetta',
        full: 'create-mosetta',
      });

      expect(runtimeNaming.isValidPackageName('@mosetta/docs')).toBe(true);
      expect(runtimeNaming.PACKAGE_NAME_RE.test('@mosetta/docs')).toBe(true);

      expect(runtimeNaming.packageOfId('@acme/ui@1.2.3/forms/button/component')).toBe('@acme/ui');
      expect(runtimeNaming.packageOfId('@acme/ui@1.2.3/forms/button')).toBe('@acme/ui');
      expect(runtimeNaming.packageOfId('playground@0.1.0/hero')).toBe('playground');
      expect(runtimeNaming.packageOfId('deps/@mosetta/runtime@0.0.44')).toBe('@mosetta/runtime');
      expect(runtimeNaming.packageOfId('deps/react@19.2.0/jsx-runtime')).toBe('react');
      expect(runtimeNaming.packageOfId('not-a-valid-id')).toBeNull();
    });

    it('formats and parses tile IDs across all facets, nested tiles, and distribution IDs', () => {
      const facets = [
        'component',
        'editor',
        'server',
        'script',
        'styles',
        'settings',
        'events',
        'prefab',
        'ssr',
        'doc',
        'distribution',
      ];
      for (const facet of facets) {
        expect(runtimeNaming.TILE_FACETS.has(facet)).toBe(true);
        const tile = facet === 'distribution' ? runtimeNaming.DISTRIBUTION_TILE_NAME : 'forms/inputs/button';
        const formatted = runtimeNaming.formatTileId({
          pkg: '@acme/ui',
          version: '1.2.3',
          tile,
          facet,
        });
        expect(formatted).toBe(`@acme/ui@1.2.3/${tile}/${facet}`);
        expect(runtimeNaming.parseTileId(formatted)).toEqual({
          pkg: '@acme/ui',
          version: '1.2.3',
          tile,
          facet,
        });
      }

      const unscoped = runtimeNaming.formatTileId({
        pkg: 'blog',
        version: '0.5.0',
        tile: 'a/b/c',
        facet: 'component',
      });
      expect(unscoped).toBe('blog@0.5.0/a/b/c/component');
      expect(runtimeNaming.parseTileId(unscoped)).toEqual({
        pkg: 'blog',
        version: '0.5.0',
        tile: 'a/b/c',
        facet: 'component',
      });

      const dist = runtimeNaming.formatDistributionId('@mosetta/docs', '0.1.0');
      expect(dist).toBe('@mosetta/docs@0.1.0/__palette__/distribution');
      expect(runtimeNaming.parseTileId(dist)).toEqual({
        pkg: '@mosetta/docs',
        version: '0.1.0',
        tile: '__palette__',
        facet: 'distribution',
      });
    });

    it('formats, parses, and maps npm deps/<spec>@<ver> IDs and CDN paths', () => {
      const runtimeDep = runtimeNaming.formatDepId('@mosetta/runtime', '0.0.44');
      expect(runtimeDep).toBe('deps/@mosetta/runtime@0.0.44');
      expect(runtimeNaming.isDepId(runtimeDep)).toBe(true);
      expect(runtimeNaming.parseDepId(runtimeDep)).toEqual({
        pkg: '@mosetta/runtime',
        version: '0.0.44',
        subpath: null,
        specifier: '@mosetta/runtime',
      });
      expect(runtimeNaming.depCdnPath(runtimeDep)).toBe('deps/@mosetta/runtime@0.0.44/runtime@0.0.44.js');
      expect(runtimeNaming.depCdnPath('deps/pkg@1.0.0')).toBe('deps/pkg@1.0.0/pkg@1.0.0.js');
      expect(runtimeNaming.depCdnPath('deps/pkg@1.0.0/index')).toBe('deps/pkg@1.0.0/index.js');

      const jsxDep = runtimeNaming.formatDepId('react/jsx-runtime', '19.2.0');
      expect(jsxDep).toBe('deps/react@19.2.0/jsx-runtime');
      expect(runtimeNaming.parseDepId(jsxDep)).toEqual({
        pkg: 'react',
        version: '19.2.0',
        subpath: 'jsx-runtime',
        specifier: 'react/jsx-runtime',
      });
      expect(runtimeNaming.depCdnPath(jsxDep)).toBe('deps/react@19.2.0/jsx-runtime.js');

      const cssDep = runtimeNaming.formatDepId('@acme/tokens/theme.css', '2.1.0');
      expect(cssDep).toBe('deps/@acme/tokens@2.1.0/theme.css');
      expect(runtimeNaming.depCdnPath(cssDep)).toBe('deps/@acme/tokens@2.1.0/theme.css');

      const mjsDep = runtimeNaming.formatDepId('pkg/entry.mjs', '1.0.0');
      expect(runtimeNaming.depCdnPath(mjsDep)).toBe('deps/pkg@1.0.0/entry.mjs');
    });

    it('disambiguates blueprint shorthand refs vs explicit facets and facet-named tiles', () => {
      const shorthand = runtimeNaming.formatBlueprintRef({
        pkg: '@acme/ui',
        version: '1.0.0',
        tile: 'forms/button',
      });
      expect(shorthand).toBe('@acme/ui@1.0.0/forms/button');
      expect(runtimeNaming.parseBlueprintRef(shorthand)).toEqual({
        pkg: '@acme/ui',
        version: '1.0.0',
        tile: 'forms/button',
        facet: 'component',
      });

      const explicitEditor = runtimeNaming.formatBlueprintRef({
        pkg: '@acme/ui',
        version: '1.0.0',
        tile: 'forms/button',
        facet: 'editor',
      });
      expect(explicitEditor).toBe('@acme/ui@1.0.0/forms/button/editor');
      expect(runtimeNaming.parseBlueprintRef(explicitEditor)).toEqual({
        pkg: '@acme/ui',
        version: '1.0.0',
        tile: 'forms/button',
        facet: 'editor',
      });

      const facetNamedTile = runtimeNaming.formatBlueprintRef({
        pkg: '@acme/ui',
        version: '1.0.0',
        tile: 'forms/styles',
        facet: 'component',
      });
      expect(facetNamedTile).toBe('@acme/ui@1.0.0/forms/styles/component');
      expect(runtimeNaming.parseBlueprintRef(facetNamedTile)).toEqual({
        pkg: '@acme/ui',
        version: '1.0.0',
        tile: 'forms/styles',
        facet: 'component',
      });

      expect(runtimeNaming.parseBlueprintRef('@acme/ui@1.0.0/forms/distribution')).toEqual({
        pkg: '@acme/ui',
        version: '1.0.0',
        tile: 'forms/distribution',
        facet: 'component',
      });
      expect(runtimeNaming.parseBlueprintRef('@acme/ui@1.0.0/__palette__/distribution')).toEqual({
        pkg: '@acme/ui',
        version: '1.0.0',
        tile: '__palette__',
        facet: 'distribution',
      });
    });

    it('handles prefab refs, draft override IDs, and isModuleUrl discrimination', () => {
      const prefabRef = runtimeNaming.formatPrefabRef('@mosetta/blog-kit', 'postCard');
      expect(prefabRef).toBe('@mosetta/blog-kit@live/postCard/prefab');
      expect(runtimeNaming.parsePrefabRef(prefabRef)).toEqual({
        pkg: '@mosetta/blog-kit',
        name: 'postCard',
      });

      const scopedDraft = runtimeNaming.formatDraftId('@mosetta/docs', 'pr-42-v1');
      expect(scopedDraft).toBe('@mosetta/docs:pr-42-v1');
      expect(runtimeNaming.parseDraftId(scopedDraft)).toEqual({
        pkg: '@mosetta/docs',
        draft: 'pr-42-v1',
      });
      expect(runtimeNaming.parseDraftId('docs:v1')).toEqual({
        pkg: 'docs',
        draft: 'v1',
      });

      expect(runtimeNaming.isModuleUrl('https://code.example.test/pkg@1.0.0/card/card.component.js')).toBe(true);
      expect(runtimeNaming.isModuleUrl('http://localhost:4100/deps/react@19.2.0/react@19.2.0.js')).toBe(true);
      expect(runtimeNaming.isModuleUrl('/@acme/ui@1.0.0/card/card.component.js')).toBe(true);
      expect(runtimeNaming.isModuleUrl('@acme/ui@1.0.0/card/component')).toBe(false);
      expect(runtimeNaming.isModuleUrl('deps/@mosetta/runtime@0.0.44')).toBe(false);

      expect(runtimeNaming.tileBaseOf('hero')).toBe('hero');
      expect(runtimeNaming.tileBaseOf('forms/button')).toBe('button');
      expect(runtimeNaming.tileBaseOf('card/styles')).toBe('styles');

      expect(runtimeNaming.tileCssFilename('forms/button')).toBe('button.styles.css');
      expect(runtimeNaming.tileCssFilename('forms/button', 'editor')).toBe('button.editor.css');

      expect(runtimeNaming.tileArtifactFilename('forms/button', 'component')).toBe('button.component.js');
      expect(runtimeNaming.tileArtifactFilename('forms/button', 'component', 'json')).toBe('button.component.json');
      expect(runtimeNaming.tileArtifactFilename('forms/button', 'component', 'css')).toBe('button.styles.css');
      expect(runtimeNaming.tileArtifactFilename('forms/button', 'component', 'map')).toBe('button.component.js.map');
      expect(runtimeNaming.tileArtifactFilename('forms/button', 'server')).toBe('button.server.mjs');
      expect(runtimeNaming.tileArtifactFilename('__palette__/distribution', 'distribution', 'json')).toBe('distribution.json');

      expect(runtimeNaming.tileArtifactPath('@acme/ui@1.0.0/forms/button/component'))
        .toBe('@acme/ui@1.0.0/forms/button/button.component.js');
      expect(runtimeNaming.tileArtifactPath('@acme/ui@1.0.0/forms/button'))
        .toBe('@acme/ui@1.0.0/forms/button/button.component.js');
      expect(runtimeNaming.entityArtifactPath('@acme/ui@1.0.0/card/component', 'css'))
        .toBe('@acme/ui@1.0.0/card/card.styles.css');
      expect(runtimeNaming.entityArtifactPath('deps/react@19.2.0/jsx-runtime'))
        .toBe('deps/react@19.2.0/jsx-runtime.js');

      expect(runtimeNaming.parseTileArtifactPath('acme@1.0.0/card/styles/styles.styles.css')).toEqual({
        pkg: 'acme',
        version: '1.0.0',
        tile: 'card/styles',
        tileBase: 'styles',
        facet: 'component',
        id: 'acme@1.0.0/card/styles/component',
        ext: 'css',
      });
      expect(runtimeNaming.parseTileArtifactPath('acme@1.0.0/card/styles.css')).toBeNull();
      expect(runtimeNaming.parseTileArtifactPath('acme@1.0.0/card/styles/styles.css')).toBeNull();
    });
  });

  describe('Tier 2: Invalid package names, traversal, malformed versions & DAG constraints', () => {
    it('rejects invalid npm package names including uppercase, double dots, boundary dots, and length limits', () => {
      const invalidNames = [
        '',
        'BadPkg',
        '@Acme/pkg',
        '@acme/a..b',
        '.pkg',
        'pkg.',
        '@only-scope',
        'a'.repeat(65),
        `@${'a'.repeat(65)}/ok`,
        `@${'a'.repeat(64)}/${'b'.repeat(64)}`.repeat(2),
        123,
        null,
        undefined,
      ];
      for (const bad of invalidNames) {
        expect(runtimeNaming.parsePackageName(bad)).toBeNull();
        expect(runtimeNaming.isValidPackageName(bad)).toBe(false);
      }
      expect(runtimeNaming.isValidPackageName('a'.repeat(64))).toBe(true);
      expect(runtimeNaming.isValidPackageName(`@${'a'.repeat(64)}/${'b'.repeat(64)}`)).toBe(true);
    });

    it('rejects path traversal and unsafe characters across all canonical ID parsers', () => {
      const unsafeSegments = ['../secret', 'a/../b', '%2e%2e/secret', '%2E%2E', 'a\\b', 'a\0b', 'a//b', '/leading', 'trailing/', '@at-tile'];
      for (const seg of unsafeSegments) {
        expect(runtimeNaming.parseTileId(`@acme/ui@1.0.0/${seg}/component`)).toBeNull();
        expect(runtimeNaming.parseBlueprintRef(`@acme/ui@1.0.0/${seg}`)).toBeNull();
        expect(runtimeNaming.parseDepId(`deps/react@19.2.0/${seg}`)).toBeNull();
        expect(runtimeNaming.parsePrefabRef(`@acme/ui@live/${seg}/prefab`)).toBeNull();
      }
      expect(runtimeNaming.parseDraftId('@acme/ui:../evil')).toBeNull();
      expect(runtimeNaming.parseDraftId('@acme/ui:bad\0draft')).toBeNull();
    });

    it('rejects malformed @ver, missing facets/prefixes, and live-version boundary violations', () => {
      expect(runtimeNaming.parseTileId('@acme/ui@1.0.0/card')).toBeNull();
      expect(runtimeNaming.parseTileId('@acme/ui@1.0.0/card/unknownfacet')).toBeNull();
      expect(runtimeNaming.parseTileId('@acme/ui/card/component')).toBeNull();
      expect(runtimeNaming.parseTileId('@acme/ui@1.0.0//component')).toBeNull();

      expect(runtimeNaming.parseDepId('deps/react@live')).toBeNull();
      expect(runtimeNaming.parseDepId('react@19.2.0')).toBeNull();
      expect(runtimeNaming.depCdnPath('invalid-dep')).toBeNull();

      expect(runtimeNaming.parsePrefabRef('@acme/ui@1.0.0/header/prefab')).toBeNull();
      expect(runtimeNaming.parsePrefabRef('@acme/ui@live/header/component')).toBeNull();

      expect(runtimeNaming.parseDraftId('@acme/ui')).toBeNull();
      expect(runtimeNaming.parseDraftId(':draft')).toBeNull();
      expect(runtimeNaming.parseDraftId('@acme/ui:')).toBeNull();
      expect(runtimeNaming.parseDraftId('@acme/ui:a..b')).toBeNull();
    });

    it('rejects legacy namespace-prefixed module IDs in every canonical naming parser', () => {
      const legacyTile = `${LEGACY_NS_MARKER}acme_t_component_n_card_v_0_0_1`;
      const legacyDep = `${LEGACY_NS_MARKER}package_t_package_n_react_v_19_2_0`;
      const legacyPrefab = `${LEGACY_NS_MARKER}acme_t_prefab_n_header_v_live`;

      for (const legacy of [legacyTile, legacyDep, legacyPrefab]) {
        expect(runtimeNaming.parsePackageName(legacy)).toBeNull();
        expect(runtimeNaming.parseTileId(legacy)).toBeNull();
        expect(runtimeNaming.parseBlueprintRef(legacy)).toBeNull();
        expect(runtimeNaming.parseDepId(legacy)).toBeNull();
        expect(runtimeNaming.parsePrefabRef(legacy)).toBeNull();
        expect(runtimeNaming.parseDraftId(legacy)).toBeNull();
        expect(runtimeNaming.packageOfId(legacy)).toBeNull();
      }
    });

    it('round-trips prerelease and build-metadata semver versions across all parsers', () => {
      const ver = '1.2.3-beta.4+build.7';
      const tileId = runtimeNaming.formatTileId({ pkg: '@acme/ui', version: ver, tile: 'forms/btn', facet: 'component' });
      expect(runtimeNaming.parseTileId(tileId)).toEqual({
        pkg: '@acme/ui',
        version: ver,
        tile: 'forms/btn',
        facet: 'component',
      });

      const depId = runtimeNaming.formatDepId('@acme/utils/date', ver);
      expect(runtimeNaming.parseDepId(depId)).toEqual({
        pkg: '@acme/utils',
        version: ver,
        subpath: 'date',
        specifier: '@acme/utils/date',
      });
      expect(runtimeNaming.depCdnPath(depId)).toBe(`deps/@acme/utils@${ver}/date.js`);

      const bpRef = runtimeNaming.formatBlueprintRef({ pkg: '@acme/ui', version: ver, tile: 'forms/btn' });
      expect(runtimeNaming.parseBlueprintRef(bpRef)).toEqual({
        pkg: '@acme/ui',
        version: ver,
        tile: 'forms/btn',
        facet: 'component',
      });
    });

    it('enforces acyclic @mosetta/core -> @mosetta/runtime DAG and browser-safe zero-Node imports', () => {
      const corePkg = readJson(path.join(MOSETTA_ROOT, 'packages', 'core', 'package.json'));
      const runtimePkg = readJson(path.join(MOSETTA_ROOT, 'packages', 'runtime', 'package.json'));

      const coreDeps = Object.keys(corePkg.dependencies ?? {});
      expect(coreDeps.filter((d) => d.startsWith('@mosetta/'))).toEqual([]);
      expect(corePkg.exports['./naming']).toBe('./src/naming.mjs');

      expect(runtimePkg.dependencies['@mosetta/core']).toBeTruthy();
      expect(runtimePkg.exports['./naming']).toBe('./src/naming.js');

      const namingSrc = fs.readFileSync(path.join(MOSETTA_ROOT, 'packages', 'core', 'src', 'naming.mjs'), 'utf8');
      expect(namingSrc).not.toMatch(/from\s+['"](?:node:|react|cloudflare:)/);
      expect(namingSrc).not.toMatch(/\b(?:window|document)\b/);
    });
  });
});

describe('Feature 4 (CSS & Docs): CSS scoping, React scope parity & tileDocHref', () => {
  describe('Tier 1: Core CSS scope parity, build CSS scoping, DOM scope & doc hrefs', () => {
    it('keeps cssScopeClass and @mosetta/react tileScopeClass identical across shorthand, full ID, and parsed ref', () => {
      const shorthand = '@mosetta/blog-kit@0.0.6/forms/card';
      const fullId = '@mosetta/blog-kit@0.0.6/forms/card/component';
      const parsedRef = parseReference(shorthand);

      const fromNamingShort = runtimeNaming.cssScopeClass(shorthand);
      const fromNamingFull = runtimeNaming.cssScopeClass(fullId);
      const fromReactShort = tileScopeClass(shorthand);
      const fromReactFull = tileScopeClass(fullId);
      const fromReactObj = tileScopeClass(parsedRef);

      expect(fromNamingShort).toBe(fromNamingFull);
      expect(fromReactShort).toBe(fromNamingShort);
      expect(fromReactFull).toBe(fromNamingShort);
      expect(fromReactObj).toBe(fromNamingShort);
      expect(fromNamingShort).toMatch(/^m-[a-zA-Z0-9_-]+-[0-9a-f]{8}$/);
      expect(fromNamingShort).not.toContain('@');
      expect(fromNamingShort).not.toContain('/');
      expect(fromNamingShort).not.toContain('.');
    });

    it('scopes built tile <tileBase>.styles.css with valid selector and leaves @keyframes steps unprefixed', async () => {
      const rootDir = tracker.makeTempDir('pnp-f4-css-build-');
      createPalettePackage(rootDir, {
        name: '@mosetta/blog-kit',
        version: '0.0.6',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: { './forms/card': './tiles/forms/card.component.tsx' },
        mosetta: { title: 'Blog Kit' },
        fileMap: {
          'tiles/forms/card.component.tsx': componentSource('Card', { cssImport: './card.styles.css' }),
          'tiles/forms/card.styles.css': `${stylesSource('.card-box', 'rgb(1, 2, 3)')}\n@keyframes fade { from { opacity: 0; } to { opacity: 1; } }\n`,
        },
      });

      const { state } = await buildInMemory(rootDir, { mode: 'development' });
      const css = state.fs.get('public/@mosetta/blog-kit@0.0.6/forms/card/card.styles.css');
      const expectedClass = tileScopeClass('@mosetta/blog-kit@0.0.6/forms/card');

      expect(css).toBeTruthy();
      expect(css).toContain(`.${expectedClass} .card-box`);
      expect(css).not.toContain('.@mosetta');
      expect(css).toMatch(/@keyframes fade\s*\{\s*from\s*\{/);
      expect(css).not.toContain(`.${expectedClass} from`);
    }, COLD_BUILD_TIMEOUT);

    it('renders BlueprintRoot DOM scope host matching built <tileBase>.styles.css selector in jsdom', async () => {
      const bundleTmp = tracker.makeTempDir('pnp-f4-react-dom-');
      const mountSource = [
        "import { createRoot } from 'react-dom/client';",
        "import { DefaultRootComponent, NODE_ID_ATTRIBUTE, tileScopeClass } from '@mosetta/react/internal';",
        "import { MODULES_HOLDER_GLOBAL } from '@mosetta/runtime/client';",
        'export async function renderScopedCard() {',
        "  const ref = '@mosetta/blog-kit@0.0.6/forms/card';",
        '  const tree = {',
        '    id: "root",',
        '    reference: "@mosetta/blog-kit@0.0.6/root",',
        '    pattern: "/",',
        '    children: [{ id: "card-node-1", reference: ref, settings: {}, children: [] }],',
        '  };',
        '  (globalThis as Record<string, unknown>)[MODULES_HOLDER_GLOBAL] = {',
        '    getModule: (r: string) => (r === ref ? { reference: r, module: { Component: () => <span className="card-box">OK</span> } } : undefined),',
        '  };',
        '  const host = document.createElement("div");',
        '  document.body.appendChild(host);',
        '  const root = createRoot(host);',
        '  try {',
        '    root.render(<DefaultRootComponent moduleTreeNode={tree} />);',
        '    for (let i = 0; i < 60; i += 1) {',
        '      if (host.querySelector(`[${NODE_ID_ATTRIBUTE}="card-node-1"]`)) break;',
        '      await new Promise((r) => setTimeout(r, 10));',
        '    }',
        '    const nodeEl = host.querySelector(`[${NODE_ID_ATTRIBUTE}="card-node-1"]`);',
        '    return { className: nodeEl?.getAttribute("class") ?? null, expected: tileScopeClass(ref), text: host.textContent };',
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

      const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
      const restore = swapGlobals(dom);
      try {
        const mod = await import(pathToFileURL(outMjs).href);
        const result = await mod.renderScopedCard();
        expect(typeof DefaultRootComponent).toBe('function');
        expect(NODE_ID_ATTRIBUTE).toBe('data-mosetta-node');
        expect(result.text).toContain('OK');
        expect(result.className).toBe(result.expected);
        expect(result.className).toBe(runtimeNaming.cssScopeClass('@mosetta/blog-kit@0.0.6/forms/card'));
      } finally {
        restore();
      }
    }, COLD_BUILD_TIMEOUT);

    it('resolves relative tileDocHref links for anchors, same-palette nested tiles, and scoped cross-palette targets', () => {
      const index = new DocIndex();
      const cardMod = makeDocModule('@mosetta/ui/card', '@mosetta/ui', 'card', 'Card');
      const buttonMod = makeDocModule('@mosetta/ui/forms/button', '@mosetta/ui', 'forms/button', 'Button', [
        { title: 'Styling', anchor: 'styling' },
      ]);
      const badgeMod = makeDocModule('@acme/kit/badge', '@acme/kit', 'badge', 'Badge');

      index.add(cardMod).add(buttonMod).add(badgeMod);

      const paths = new Map([
        ['@mosetta/ui/card', '@mosetta/ui@1.0.0/card/doc.md'],
        ['@mosetta/ui/forms/button', '@mosetta/ui@1.0.0/forms/button/doc.md'],
        ['@acme/kit/badge', '@acme/kit@0.1.0/badge/doc.md'],
      ]);
      const hrefFor = tileDocHref(index, (m) => paths.get(m.address));

      expect(hrefFor(buttonMod)('#styling')).toBe('#styling');
      expect(hrefFor(cardMod)('forms/button#styling')).toBe('../forms/button/doc.md#styling');
      expect(hrefFor(buttonMod)('@mosetta/ui/card')).toBe('../../card/doc.md');
      expect(hrefFor(cardMod)('@acme/kit/badge')).toBe('../../../@acme/kit@0.1.0/badge/doc.md');
    });

    it('emits tile doc.md, palette doc.md, settings table, and rewritten cross-palette links in real build()', async () => {
      const wsDir = tracker.makeTempDir('pnp-f4-doc-build-');
      const kitDir = path.join(wsDir, 'packages', 'ui-kit');
      const siteDir = path.join(wsDir, 'apps', 'site');
      const stubs = createMinimalFrameworkStubs(wsDir);

      createPalettePackage(kitDir, {
        name: '@acme/ui-kit',
        version: '0.2.0',
        dependencies: stubs.dependencyVersions,
        exports: { './badge': './tiles/badge/badge.component.tsx' },
        mosetta: { title: 'Acme UI Kit' },
        fileMap: {
          'tiles/badge/badge.component.tsx': componentSource('Badge', {
            docComment: '/**\n * @doc Badge tile\n *\n * Compact status badge.\n */',
          }),
        },
      });

      createPalettePackage(siteDir, {
        name: '@acme/site',
        version: '1.0.0',
        dependencies: { ...stubs.dependencyVersions, '@acme/ui-kit': 'workspace:*' },
        exports: { './hero': './tiles/hero/hero.component.tsx' },
        mosetta: { title: 'Acme Site' },
        fileMap: {
          'tiles/hero/hero.component.tsx': componentSource('Hero', {
            docComment: '/**\n * @doc Hero block\n *\n * Pairs with {@link @acme/ui-kit/badge|Badge}.\n */',
          }),
        },
      });

      writePnpmLockfile(wsDir, {
        importers: {
          'apps/site': { dependencies: { ...stubs.linkedPackages, '@acme/ui-kit': kitDir } },
          'packages/ui-kit': { dependencies: stubs.linkedPackages },
        },
      });

      const { state } = await buildInMemory(siteDir, { mode: 'production' });
      const heroDoc = state.fs.get('public/@acme/site@1.0.0/hero/doc.md');
      const paletteDoc = state.fs.get('public/@acme/site@1.0.0/doc.md');
      const badgeDoc = state.fs.get('public/@acme/ui-kit@0.2.0/badge/doc.md');

      expect(heroDoc).toContain('# Hero block');
      expect(heroDoc).toContain('[Badge](../../ui-kit@0.2.0/badge/doc.md)');
      expect(badgeDoc).toContain('# Badge tile');
      expect(paletteDoc).toContain('# Acme Site');
      expect(paletteDoc).toContain('[hero](hero/doc.md)');
    }, COLD_BUILD_TIMEOUT);
  });

  describe('Tier 2: CSS collision isolation, foreign global neutralization & doc link errors', () => {
    it('isolates CSS scope classes across tiles, facets, versions, and packages', async () => {
      const a = tileScopeClass('@acme/ui@0.0.6/card/component');
      const b = tileScopeClass('@acme/ui@0.0.6/card/editor');
      const c = tileScopeClass('@acme/ui@0.0.7/card/component');
      const d = tileScopeClass('@other/ui@0.0.6/card/component');
      const e = tileScopeClass('@acme/ui@0.0.6/badge/component');

      expect(new Set([a, b, c, d, e]).size).toBe(5);

      const rootDir = tracker.makeTempDir('pnp-f4-css-iso-');
      createPalettePackage(rootDir, {
        name: '@acme/ui',
        version: '0.0.6',
        includeFrameworkStubs: true,
        includeLockfile: true,
        exports: {
          './card': './tiles/card/card.component.tsx',
          './badge': './tiles/badge/badge.component.tsx',
        },
        mosetta: { title: 'UI' },
        fileMap: {
          'tiles/card/card.component.tsx': componentSource('Card', { cssImport: './card.styles.css' }),
          'tiles/card/card.styles.css': stylesSource('.shared-name', 'rgb(1, 1, 1)'),
          'tiles/badge/badge.component.tsx': componentSource('Badge', { cssImport: './badge.styles.css' }),
          'tiles/badge/badge.styles.css': stylesSource('.shared-name', 'rgb(2, 2, 2)'),
        },
      });

      const { state } = await buildInMemory(rootDir, { mode: 'development' });
      const cardCss = state.fs.get('public/@acme/ui@0.0.6/card/card.styles.css');
      const badgeCss = state.fs.get('public/@acme/ui@0.0.6/badge/badge.styles.css');
      expect(cardCss).toContain(`.${a} .shared-name`);
      expect(cardCss).not.toContain(`.${e}`);
      expect(badgeCss).toContain(`.${e} .shared-name`);
      expect(badgeCss).not.toContain(`.${a}`);
    }, COLD_BUILD_TIMEOUT);

    it('emits shared foreign CSS unscoped with neutralized html/body/:root/:host selectors', async () => {
      const rootDir = tracker.makeTempDir('pnp-f4-foreign-css-');
      const vendorDir = path.join(rootDir, 'vendor', 'vendor-ui');
      const stubs = createMinimalFrameworkStubs(rootDir);

      writeFiles(vendorDir, {
        'package.json': JSON.stringify({
          name: 'vendor-ui',
          version: '1.0.0',
          exports: { './base.css': './base.css' },
        }, null, 2),
        'base.css': 'body { margin: 0; }\n:root { --accent: red; }\n.vendor-btn { display: inline-flex; }\n',
      });

      createPalettePackage(rootDir, {
        name: '@acme/consumer',
        version: '0.1.0',
        dependencies: { ...stubs.dependencyVersions, 'vendor-ui': '^1.0.0' },
        linkedDependencies: { ...stubs.linkedPackages, 'vendor-ui': vendorDir },
        includeLockfile: true,
        exports: { './box': './tiles/box/box.component.tsx' },
        mosetta: { title: 'Consumer' },
        fileMap: {
          'tiles/box/box.component.tsx': componentSource('Box', { cssImport: 'vendor-ui/base.css' }),
        },
      });

      const { state } = await buildInMemory(rootDir, { mode: 'development' });
      const vendorCss = state.fs.get('public/deps/vendor-ui@1.0.0/base.css');
      expect(vendorCss).toBeTruthy();
      expect(vendorCss).toContain('.mosetta-neutralized-global body');
      expect(vendorCss).toContain('.mosetta-neutralized-global :root');
      expect(vendorCss).toContain('.vendor-btn');
      expect(vendorCss).not.toContain(tileScopeClass('@acme/consumer@0.1.0/box'));

      const boxDesc = JSON.parse(state.fs.get('public/@acme/consumer@0.1.0/box/box.component.json'));
      expect(boxDesc.dependencies).toContain('deps/vendor-ui@1.0.0/base.css');
    }, COLD_BUILD_TIMEOUT);

    it('truncates long tile IDs cleanly without hash collisions in cssScopeClass', () => {
      const sharedPrefix = `@${'org'.repeat(6)}/${'package-name-segment'.repeat(2)}@1.0.0/${'nested/tile/'.repeat(2)}`;
      const idA = `${sharedPrefix}variant-alpha/component`;
      const idB = `${sharedPrefix}variant-beta/component`;

      const clsA = runtimeNaming.cssScopeClass(idA);
      const clsB = runtimeNaming.cssScopeClass(idB);

      expect(clsA.length).toBeLessThanOrEqual(59);
      expect(clsB.length).toBeLessThanOrEqual(59);
      expect(clsA).toMatch(/^m-[a-zA-Z0-9_-]+-[0-9a-f]{8}$/);
      expect(clsB).toMatch(/^m-[a-zA-Z0-9_-]+-[0-9a-f]{8}$/);
      expect(clsA).not.toBe(clsB);
    });

    it('rejects invalid/legacy references in parseReference and reports broken links and internal ADR leaks in DocIndex', () => {
      const legacyRef = `${LEGACY_NS_MARKER}acme_t_component_n_card_v_0_0_1`;
      expect(() => parseReference(legacyRef)).toThrow();
      expect(() => parseReference('not-valid')).toThrow();
      try {
        parseReference(legacyRef);
      } catch (err) {
        expect(err?.appErrorType).toBe('REACT_INVALID_TILE_REFERENCE');
      }

      const rootDir = tracker.makeTempDir('pnp-f4-doc-problems-');
      writeFiles(rootDir, {
        'tiles/card/card.component.tsx': [
          '/**',
          ' * @doc Broken card',
          ' *',
          ' * Points to {@link @acme/ui/missing} and cites ADR-0001 in docs/private.md.',
          ' */',
          'export default {};',
        ].join('\n'),
      });
      const apiPromise = importBuildApi().then((api) => new api.NodeFileSystem());
      return apiPromise.then((fsPort) => {
        const { module } = tileDocModule(fsPort, path.join(rootDir, 'tiles/card'), { brand: '@acme/ui', name: 'card' });
        const index = new DocIndex().add(module);
        const href = tileDocHref(index, (m) => `@acme/ui@1.0.0/${m.slug}/doc.md`);
        expect(href(module)('@acme/ui/missing')).toBeNull();
        const probs = index.problems().map((p) => p.message).join('\n');
        expect(probs).toContain('@acme/ui/missing');
        expect(probs).toContain('ADR-0001');
      });
    });

    it('rewrites deeply nested multi-segment tile doc.md links accurately in real build()', async () => {
      const wsDir = tracker.makeTempDir('pnp-f4-deep-docs-');
      const kitDir = path.join(wsDir, 'packages', 'kit');
      const appDir = path.join(wsDir, 'apps', 'app');
      const stubs = createMinimalFrameworkStubs(wsDir);

      createPalettePackage(kitDir, {
        name: '@acme/kit',
        version: '0.1.0',
        dependencies: stubs.dependencyVersions,
        exports: { './badge': './tiles/badge/badge.component.tsx' },
        mosetta: { title: 'Kit' },
        fileMap: {
          'tiles/badge/badge.component.tsx': componentSource('Badge', {
            docComment: '/**\n * @doc Kit Badge\n *\n * Shared badge.\n */',
          }),
        },
      });

      createPalettePackage(appDir, {
        name: '@acme/app',
        version: '1.0.0',
        dependencies: { ...stubs.dependencyVersions, '@acme/kit': 'workspace:*' },
        exports: {
          './forms/card': './tiles/forms/card.component.tsx',
          './forms/nested/button': './tiles/forms/nested/button.component.tsx',
        },
        mosetta: { title: 'App' },
        fileMap: {
          'tiles/forms/card.component.tsx': componentSource('Card', {
            docComment: '/**\n * @doc Form Card\n *\n * Card wrapper.\n */',
          }),
          'tiles/forms/nested/button.component.tsx': componentSource('NestedButton', {
            docComment: '/**\n * @doc Nested Button\n *\n * See {@link forms/card|Card} and {@link @acme/kit/badge|Badge}.\n */',
          }),
        },
      });

      writePnpmLockfile(wsDir, {
        importers: {
          'apps/app': { dependencies: { ...stubs.linkedPackages, '@acme/kit': kitDir } },
          'packages/kit': { dependencies: stubs.linkedPackages },
        },
      });

      const { state } = await buildInMemory(appDir, { mode: 'production' });
      const buttonDoc = state.fs.get('public/@acme/app@1.0.0/forms/nested/button/doc.md');
      expect(buttonDoc).toContain('[Card](../../card/doc.md)');
      expect(buttonDoc).toContain('[Badge](../../../../kit@0.1.0/badge/doc.md)');
    }, COLD_BUILD_TIMEOUT);
  });
});

describe('Feature 5: @mosetta/runtime loader, resolver, tileLoader & bootstrap', () => {
  describe('Tier 1: Canonical IDs, passive factory linking, catalog discovery & bootstrap start', () => {
    it('discriminates URLs vs canonical tile/dep IDs without /modules/ in createModuleLoader.resolve', async () => {
      const { createModuleLoader } = await importRuntimeLoader();
      const loader = createModuleLoader({ base: 'https://cdn.test/' });

      expect(loader.resolve('https://other.test/a.js')).toBe('https://other.test/a.js');
      expect(loader.resolve('http://localhost:4100/b.js')).toBe('http://localhost:4100/b.js');
      expect(loader.resolve('/local/entry.js')).toBe('https://cdn.test/local/entry.js');

      const tileUrl = loader.resolve('@acme/ui@1.0.0/card/component');
      expect(tileUrl).toBe('https://cdn.test/@acme/ui@1.0.0/card/card.component.js');
      expect(tileUrl).not.toContain(`/${LEGACY_MODULES_DIR}/`);

      expect(loader.resolve('@acme/ui@1.0.0/forms/btn')).toBe('https://cdn.test/@acme/ui@1.0.0/forms/btn/btn.component.js');
      expect(loader.resolve('deps/@mosetta/runtime@0.0.44')).toBe('https://cdn.test/deps/@mosetta/runtime@0.0.44/runtime@0.0.44.js');
      expect(loader.resolve('deps/react@19.2.0/jsx-runtime')).toBe('https://cdn.test/deps/react@19.2.0/jsx-runtime.js');
    });

    it('links passive factories with substitutions and resolves lazy __meta.import() with SRI', async () => {
      const { createModuleLoader } = await importRuntimeLoader();
      const registry = {};
      const loadedScripts = [];
      const substitutions = new Map([
        ['react', { createElement: (t) => ({ type: t }) }],
        ['react/jsx-runtime', { jsx: (t, p) => ({ t, p }) }],
      ]);

      const loader = createModuleLoader({
        base: 'https://cdn.test/',
        registry,
        substitutions,
        integrityOf: (id) => (id === 'deps/@acme/lazy@1.0.0' ? 'sha256-lazyhash1234567890==' : undefined),
        loadScript: (url, integrity) => {
          loadedScripts.push({ url, integrity });
          if (url.startsWith('https://cdn.test/@acme/ui@1.0.0/card/card.component.js')) {
            registry['@acme/ui@1.0.0/card/component'] = [
              (req, exports, _mod, meta) => {
                const jsx = req('deps/react@19.2.0/jsx-runtime');
                exports.__esModule = true;
                exports.default = {
                  rendered: jsx.jsx('div', { ok: true }),
                  loadLazy: () => meta.import('deps/@acme/lazy@1.0.0'),
                };
              },
              ['deps/react@19.2.0/jsx-runtime'],
            ];
          }
          if (url.startsWith('https://cdn.test/deps/@acme/lazy@1.0.0/lazy@1.0.0.js')) {
            registry['deps/@acme/lazy@1.0.0'] = [
              (_req, exports) => {
                exports.value = 'lazy-ok';
              },
              [],
            ];
          }
          return Promise.resolve();
        },
      });

      const ns = await loader.import('@acme/ui@1.0.0/card/component');
      expect(ns.default.rendered).toEqual({ t: 'div', p: { ok: true } });
      expect(loadedScripts).toHaveLength(1);

      const lazyNs = await ns.default.loadLazy();
      expect(lazyNs.value).toBe('lazy-ok');
      expect(loadedScripts[1].url).toContain('https://cdn.test/deps/@acme/lazy@1.0.0/lazy@1.0.0.js?v=');
      expect(loadedScripts[1].integrity).toBe('sha256-lazyhash1234567890==');
    });

    it('resolves deps/<spec>@<ver> root, subpath, pin remap, and ?v= token in createResolver', async () => {
      const { createResolver } = await importRuntimeResolver();
      const resolver = createResolver({
        base: 'https://cdn.test/',
        config: {
          shared: {
            '@mosetta/di': { singleton: true, pin: '0.0.44' },
          },
        },
        integrityOf: (id) => (id === 'deps/@mosetta/di@0.0.44' ? 'sha256-ABCDEFGHIJKLMNOPQRST' : undefined),
      });

      expect(resolver.resolveUrl('deps/lodash@4.17.21')).toBe('https://cdn.test/deps/lodash@4.17.21/lodash@4.17.21.js');
      expect(resolver.resolveUrl('deps/react@19.2.0/jsx-runtime')).toBe('https://cdn.test/deps/react@19.2.0/jsx-runtime.js');

      const pinned = resolver.resolve('deps/@mosetta/di@0.0.40');
      expect(pinned).toEqual({
        target: 'deps/@mosetta/di@0.0.44',
        url: 'https://cdn.test/deps/@mosetta/di@0.0.44/di@0.0.44.js?v=ABCDEFGHIJKLMNOP',
        integrity: 'sha256-ABCDEFGHIJKLMNOPQRST',
      });
    });

    it('discovers descriptors at canonical <pkg>@<ver>/<tile>/<tileBase>.<facet>.json and deps/ paths in TileCatalogIndex', async () => {
      const { TileCatalogIndex } = await importRuntimeBootstrap();
      const requested = [];
      const descriptors = new Map([
        ['https://cdn.test/@acme/ui@1.0.0/card/card.component.json', { id: '@acme/ui@1.0.0/card/component', dependencies: ['deps/pkg@1.0.0'], integrity: 'sha256-card1234567890abcdef' }],
        ['https://cdn.test/deps/pkg@1.0.0/pkg@1.0.0.json', { id: 'deps/pkg@1.0.0', dependencies: [], integrity: 'sha256-pkg1234567890abcdefg' }],
      ]);

      const index = new TileCatalogIndex({
        base: 'https://cdn.test/',
        realmCatalog: {},
        sources: {},
        placed: {},
        fetchImpl: (url) => {
          requested.push(String(url));
          return createFakeCatalogFetch(descriptors)(url);
        },
      });

      const card = await index.entityOf('@acme/ui@1.0.0/card/component', 'https://cdn.test/');
      expect(card?.id).toBe('@acme/ui@1.0.0/card/component');
      await index.ensureDescriptorBeforeLoad('deps/pkg@1.0.0', 'https://cdn.test/@acme/ui@1.0.0/card/card.component.js');
      expect(index.hasKnown('deps/pkg@1.0.0')).toBe(true);

      for (const reqUrl of requested) {
        expect(reqUrl).not.toContain(`/${LEGACY_MODULES_DIR}/`);
      }
      expect(requested).toContain('https://cdn.test/@acme/ui@1.0.0/card/card.component.json');
      expect(requested).toContain('https://cdn.test/deps/pkg@1.0.0/pkg@1.0.0.json');

      const artUrl = index.artifactUrl('@acme/ui@1.0.0/card/component', 'card.component.js', 'https://cdn.test/');
      expect(artUrl).toBe('https://cdn.test/@acme/ui@1.0.0/card/card.component.js');
    });

    it('orders deps/ stylesheets before tile <tileBase>.styles.css and deduplicates existing <link> elements', async () => {
      const { StylesheetInjector, TileCatalogIndex } = await importRuntimeBootstrap();
      const dom = new JSDOM('<!doctype html><html><head><link rel="stylesheet" href="https://cdn.test/deps/already@1.0.0/base.css"></head><body></body></html>', {
        url: 'https://cdn.test/',
      });
      try {
        const index = new TileCatalogIndex({
          base: 'https://cdn.test/',
          realmCatalog: {
            '@acme/ui@1.0.0/card/component': {
              id: '@acme/ui@1.0.0/card/component',
              assets: ['card.styles.css'],
              dependencies: ['deps/ui-css@1.0.0/base.css', 'deps/already@1.0.0/base.css'],
            },
            'deps/ui-css@1.0.0/base.css': {
              id: 'deps/ui-css@1.0.0/base.css',
              assets: ['base.css'],
              dependencies: [],
            },
            'deps/already@1.0.0/base.css': {
              id: 'deps/already@1.0.0/base.css',
              assets: ['base.css'],
              dependencies: [],
            },
          },
          sources: {},
          placed: {},
        });

        const injector = new StylesheetInjector(index, dom.window.document, 20);
        await injector.ensureCss('@acme/ui@1.0.0/card/component', 'https://cdn.test/');

        const hrefs = [...dom.window.document.querySelectorAll('link[rel="stylesheet"]')].map((el) => el.getAttribute('href'));
        expect(hrefs.filter((h) => h === 'https://cdn.test/deps/already@1.0.0/base.css')).toHaveLength(1);
        const depIdx = hrefs.findIndex((h) => h?.includes('deps/ui-css@1.0.0/base.css'));
        const tileIdx = hrefs.findIndex((h) => h?.includes('@acme/ui@1.0.0/card/card.styles.css'));
        expect(depIdx).toBeGreaterThanOrEqual(0);
        expect(tileIdx).toBeGreaterThan(depIdx);
      } finally {
        dom.window.close();
      }
    });

    it('boots #pageContent with canonical refs and catalog slice in start(), setting data-modules-holder', async () => {
      const { installLoaderFromPage, start } = await importRuntimeBootstrap();
      const envelope = {
        id: 'home',
        reference: '@acme/app@1.0.0/main',
        hostBase: 'https://cdn.test/',
        catalog: {
          '@acme/app@1.0.0/main': { id: '@acme/app@1.0.0/main', assets: [], dependencies: [] },
          '@acme/app@1.0.0/main/component': { id: '@acme/app@1.0.0/main/component', assets: [], dependencies: [] },
        },
        children: [],
      };
      const dom = makeBootDom(envelope, 'https://cdn.test/index.html');
      const restore = swapGlobals(dom);
      try {
        const ctx = installLoaderFromPage();
        expect(globalThis.__mosettaLoader__).toBe(ctx.moduleLoader);
        expect(ctx.base).toBe('https://cdn.test/');

        globalThis.__mosetta__['@acme/app@1.0.0/main/component'] = [
          (_req, exports) => {
            exports.__esModule = true;
            exports.default = { Component: () => 'AppRoot' };
          },
          [],
        ];
        globalThis.__mosetta__['@acme/app@1.0.0/main'] = globalThis.__mosetta__['@acme/app@1.0.0/main/component'];

        const started = await start();
        expect(started).toBeTruthy();
        expect(started.rootEl.getAttribute('data-modules-holder')).toBe('__mosettaModules__');
        expect(started.holder.getModule('@acme/app@1.0.0/main')?.module?.Component).toBeTypeOf('function');
      } finally {
        restore();
      }
    });
  });

  describe('Tier 2: Multi-provider co-location, SRI edge cases, warnings, retries & legacy URL rejection', () => {
    it('co-locates isolated deps with their importer root while forcing singleton deps to host base and respecting baseOf', async () => {
      const { createResolver } = await importRuntimeResolver();
      const resolver = createResolver({
        base: 'https://host.test/',
        config: {
          shared: {
            '@mosetta/di': { singleton: true },
          },
        },
        baseOf: (id) => (id === 'deps/catalog-placed@1.0.0' ? 'https://cdn-c.test/custom/' : undefined),
      });

      const parentUrl = 'https://cdn-b.test/p2/@acme/kit@0.1.0/card/card.component.js';
      expect(resolver.resolveUrl('deps/iso-util@2.0.0', parentUrl)).toBe('https://cdn-b.test/p2/deps/iso-util@2.0.0/iso-util@2.0.0.js');
      expect(resolver.resolveUrl('deps/@mosetta/di@0.0.44', parentUrl)).toBe('https://host.test/deps/@mosetta/di@0.0.44/di@0.0.44.js');
      expect(resolver.resolveUrl('deps/catalog-placed@1.0.0', parentUrl)).toBe('https://cdn-c.test/custom/deps/catalog-placed@1.0.0/catalog-placed@1.0.0.js');
    });

    it('encodes base64url SRI version tokens, preserves existing query params, and attaches SRI attributes on <script>', async () => {
      const { versionTokenOf, versionedUrl } = await importRuntimeResolver();
      const { createBrowserScriptLoader } = await importRuntimeLoader();

      expect(versionTokenOf(undefined)).toBeNull();
      expect(versionTokenOf('')).toBeNull();
      const token = versionTokenOf('sha256-Ab+Cd/EfGhIjKlMnOpQr==');
      expect(token).toBe('Ab-Cd_EfGhIjKlMn');
      expect(token.length).toBe(16);
      expect(versionedUrl('https://cdn.test/a.js?q=1', 'sha256-Ab+Cd/EfGhIjKlMnOpQr=='))
        .toBe('https://cdn.test/a.js?q=1&v=Ab-Cd_EfGhIjKlMn');

      const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: 'https://cdn.test/' });
      const restore = swapGlobals(dom);
      try {
        const loadScript = createBrowserScriptLoader();
        const promise = loadScript('https://cdn.test/@acme/ui@1.0.0/forms/inputs/btn/btn.component.js', 'sha256-Ab+Cd/EfGhIjKlMnOpQr==');
        const scriptEl = dom.window.document.querySelector('script[src*="forms/inputs/btn/btn.component.js"]');
        expect(scriptEl).toBeTruthy();
        expect(scriptEl.integrity).toBe('sha256-Ab+Cd/EfGhIjKlMnOpQr==');
        expect(scriptEl.crossOrigin).toBe('anonymous');
        scriptEl.dispatchEvent(new dom.window.Event('load'));
        await expect(promise).resolves.toBeUndefined();
      } finally {
        restore();
      }
    });

    it('emits dotted semver singleton mismatch warning once per mismatch and stays silent on equal version', async () => {
      const { createResolver } = await importRuntimeResolver();
      const warnings = [];
      const resolver = createResolver({
        base: 'https://cdn.test/',
        config: {
          shared: {
            react: { singleton: true, pin: '19.2.0' },
          },
        },
        warn: (msg) => warnings.push(msg),
      });

      resolver.resolve('deps/react@19.2.0');
      expect(warnings).toHaveLength(0);

      resolver.resolve('deps/react@18.0.0', 'https://cdn.test/@acme/ui@1.0.0/card/card.component.js');
      resolver.resolve('deps/react@18.0.0', 'https://cdn.test/@acme/ui@1.0.0/other/other.component.js');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('18.0.0 → 19.2.0');
      expect(warnings[0]).not.toContain('18_0_0');
    });

    it('recovers via createTileLoader.forget after transient script failures and returns null for non-dep IDs in createResolver', async () => {
      const { createModuleLoader } = await importRuntimeLoader();
      const { createResolver } = await importRuntimeResolver();
      const { createTileLoader } = await importRuntimeTileLoader();

      const resolver = createResolver({ base: 'https://cdn.test/' });
      expect(resolver.resolveUrl('@acme/ui@1.0.0/card/component')).toBeNull();
      expect(resolver.resolveUrl('https://cdn.test/deps/react@19.2.0/react@19.2.0.js')).toBeNull();

      let attempts = 0;
      const registry = {};
      const moduleLoader = createModuleLoader({
        base: 'https://cdn.test/',
        registry,
        loadScript: () => {
          attempts += 1;
          if (attempts === 1) return Promise.reject(new Error('network blip'));
          registry['@acme/ui@1.0.0/card/component'] = [
            (_req, exports) => {
              exports.__esModule = true;
              exports.default = { Component: () => 'Recovered' };
            },
            [],
          ];
          return Promise.resolve();
        },
      });

      const tileLoader = createTileLoader(moduleLoader, (ref) => ref);
      const first = await tileLoader.load('@acme/ui@1.0.0/card/component');
      expect(first.error?.message).toContain('network blip');
      tileLoader.forget('@acme/ui@1.0.0/card/component');
      const second = await tileLoader.load('@acme/ui@1.0.0/card/component');
      expect(second.error).toBeUndefined();
      expect(second.module?.Component).toBeTypeOf('function');
    });

    it('extracts canonical IDs from canonical URLs and rejects legacy module-dir and prefixed strings', async () => {
      const { createModuleLoader, extractModuleIdFromUrl } = await importRuntimeLoader();

      expect(extractModuleIdFromUrl('https://cdn.test/@acme/ui@1.0.0/forms/card/card.component.js'))
        .toBe('@acme/ui@1.0.0/forms/card/component');
      expect(extractModuleIdFromUrl('https://cdn.test/@acme/ui@1.0.0/forms/card/component.js')).toBeNull();
      expect(extractModuleIdFromUrl('https://cdn.test/deps/@mosetta/runtime@0.0.44/runtime@0.0.44.js'))
        .toBe('deps/@mosetta/runtime@0.0.44');
      expect(extractModuleIdFromUrl('https://cdn.test/deps/pkg@1.0.0/index.js'))
        .toBe('deps/pkg@1.0.0/index');
      expect(extractModuleIdFromUrl('https://cdn.test/deps/react@19.2.0/jsx-runtime.js'))
        .toBe('deps/react@19.2.0/jsx-runtime');
      expect(extractModuleIdFromUrl(`https://cdn.test/${LEGACY_MODULES_DIR}/foo/foo.js`)).toBeNull();

      const loader = createModuleLoader({ base: 'https://cdn.test/' });
      const legacyId = `${LEGACY_NS_MARKER}acme_t_component_n_card_v_0_0_1`;
      expect(extractModuleIdFromUrl(`https://cdn.test/${legacyId}.js`)).toBeNull();
      let legacyResolved = null;
      try {
        legacyResolved = loader.resolve(legacyId);
      } catch {
        legacyResolved = null;
      }
      if (legacyResolved !== null) {
        expect(legacyResolved).not.toContain(`/${LEGACY_MODULES_DIR}/`);
        expect(legacyResolved).not.toMatch(/\.js(?:[?#]|$)/);
      }
    });
  });
});
