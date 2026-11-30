import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { packageDirOf } from '../../build/src/packagesResolver.mjs';
import { createEsbuildEngine } from '../../cli/src/esbuildEngine.mjs';
import { NodeFileSystem } from '../../cli/src/host/nodeFileSystem.mjs';
import { frameworkFileOf } from '../../cli/src/scanner.mjs';
import {
  normalizeTileHostBases,
  renderShowcaseHtml,
  safeInlineJson,
  toTileHostBase,
} from '../../cli/src/showcaseHtml.mjs';
import {
  SPA_CONFIG_FORMAT,
  buildSpaConfig,
  fetchTileHostCatalogs,
  parseProjectLanguages,
  parseTileHostFlag,
  renderSpaShellHtml,
  resolveTileHosts,
} from '../../cli/src/spaBuild.mjs';
import { staticBuild } from '../../cli/src/staticBuild.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function extractInlineScript(html: string): string {
  const match = /<script>([\s\S]*?)<\/script>/.exec(html);
  if (!match) throw new Error('expected inline <script> tag');
  return match[1];
}

function createFixtureProject(options: {
  brand?: string;
  tileHosts?: Record<string, string> | readonly string[];
  languages?: { languages: string[]; defaultLanguage?: string };
  pages?: Record<string, Record<string, unknown>>;
  withServerSide?: boolean;
} = {}): string {
  const brand = options.brand ?? 'demo-shop';
  const dir = makeTempDir('mosetta-spa-showcase-');
  fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify({
    name: brand,
    version: '1.0.0',
    private: true,
    dependencies: {},
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'package-lock.json'), `${JSON.stringify({
    name: brand,
    version: '1.0.0',
    lockfileVersion: 3,
    packages: {
      '': { name: brand, version: '1.0.0', dependencies: {} },
    },
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'mosetta.json'), `${JSON.stringify({
    type: options.pages ? 'app' : 'library',
    brand,
    ...(options.tileHosts !== undefined ? { tileHosts: options.tileHosts } : {}),
  }, null, 2)}\n`);
  if (options.languages) {
    fs.writeFileSync(path.join(dir, 'config.json'), `${JSON.stringify(options.languages, null, 2)}\n`);
  }

  const tileDir = path.join(dir, 'tiles', 'banner');
  fs.mkdirSync(tileDir, { recursive: true });
  fs.writeFileSync(path.join(tileDir, 'banner.styles.css'), '.banner { color: #0f172a; }\n');
  fs.writeFileSync(path.join(tileDir, 'banner.component.tsx'), [
    'import \'./banner.styles.css\';',
    'export default {',
    '  Component() { return null; },',
    '  defaultSettings() { return { heading: \'Hello\', count: 2, featured: true, theme: \'light\' }; },',
    '};',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(tileDir, 'banner.editor.tsx'), [
    'export default {',
    '  Component() { return null; },',
    '};',
    '',
  ].join('\n'));
  if (options.withServerSide) {
    fs.writeFileSync(path.join(tileDir, 'banner.server.ts'), [
      'export async function ping() { return { ok: true }; }',
      '',
    ].join('\n'));
  }

  if (options.pages) {
    for (const [pageName, doc] of Object.entries(options.pages)) {
      const pageDir = path.join(dir, 'pages', pageName, 'versions');
      fs.mkdirSync(pageDir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'pages', pageName, 'page.json'), `${JSON.stringify({ live: 1 }, null, 2)}\n`);
      fs.writeFileSync(path.join(pageDir, '1.json'), `${JSON.stringify(doc, null, 2)}\n`);
    }
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('palette showcase HTML generation', () => {
  it('normalizes tileHost bases from released URLs and host lists', () => {
    expect(toTileHostBase('https://code.mosetta.org/platform/modules.json')).toBe('https://code.mosetta.org/platform/');
    expect(toTileHostBase('https://cdn.example.com/shop')).toBe('https://cdn.example.com/shop/');
    expect(toTileHostBase('https://api.mosetta.org/v1/palettes/acme/released')).toBe('https://code.mosetta.org/platform/');
    expect(toTileHostBase('/local/file/modules.json')).toBeNull();
    expect(normalizeTileHostBases([
      'https://code.mosetta.org/platform/modules.json',
      'https://code.mosetta.org/platform/',
      'https://cdn.example.com/shop',
    ])).toEqual([
      'https://code.mosetta.org/platform/',
      'https://cdn.example.com/shop/',
    ]);
  });

  it('emits valid self-contained showcase HTML with escaped config, loader, settings editor, and Copy Palette URL', () => {
    const html = renderShowcaseHtml({
      title: 'Acme </script> Kit',
      brand: 'acme',
      tileHostBases: ['https://code.mosetta.org/platform/modules.json'],
    });
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('Copy Palette URL');
    expect(html).toContain('id="tileSearch"');
    expect(html).toContain('id="resetSettingsBtn"');
    expect(html).toContain('globalThis.__mosetta__');
    expect(html).toContain('https://code.mosetta.org/platform/');
    expect(html).not.toContain('Acme </script> Kit');
    expect(safeInlineJson({ x: '</script>' })).not.toContain('</script>');

    const scriptBody = extractInlineScript(html);
    expect(() => new vm.Script(scriptBody)).not.toThrow();
  });
});

describe('tileHosts resolution, catalog fetching, and SPA shell generation', () => {
  it('resolves tileHosts from manifest records, arrays, and CLI --tile-host flags', () => {
    expect(parseTileHostFlag('https://cdn.example.com/ui')).toEqual({
      key: null,
      url: 'https://cdn.example.com/ui/',
    });
    expect(parseTileHostFlag('shop=https://cdn.example.com/shop/modules.json')).toEqual({
      key: 'shop',
      url: 'https://cdn.example.com/shop/',
    });
    expect(() => parseTileHostFlag('ftp://bad.example.com/tiles')).toThrow(/https:\/\//);

    const fromArray = resolveTileHosts(
      ['https://code.mosetta.org/platform', 'https://cdn.example.com/platform/'],
      ['extra=https://tiles.example.org/blog', 'https://code.mosetta.org/platform/'],
    );
    expect(fromArray).toEqual({
      platform: 'https://code.mosetta.org/platform/',
      'platform-2': 'https://cdn.example.com/platform/',
      extra: 'https://tiles.example.org/blog/',
    });

    const fromRecord = resolveTileHosts(
      { platform: 'https://code.mosetta.org/platform' },
      ['platform=https://stage.mosetta.dev/platform'],
    );
    expect(fromRecord).toEqual({
      platform: 'https://stage.mosetta.dev/platform/',
    });
  });

  it('fetches modules.json from external tileHosts and collects released IDs', async () => {
    const requested: string[] = [];
    const fakeFetch: typeof fetch = (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requested.push(url);
      if (url === 'https://code.mosetta.org/platform/modules.json') {
        return Promise.resolve(Response.json([
          { id: '_ns_package_t_package_n_react_v_19_0_0', reference: { type: 'package' } },
          { id: '_ns_platform_t_component_n_root_v_1_0_0', reference: { type: 'component' } },
        ]));
      }
      if (url === 'https://cdn.example.com/shop/modules.json') {
        return Promise.resolve(Response.json([
          { id: '_ns_shop_t_component_n_card_v_2_0_0', reference: { type: 'component' } },
        ]));
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    };

    const result = await fetchTileHostCatalogs({
      platform: 'https://code.mosetta.org/platform/',
      shop: 'https://cdn.example.com/shop/',
    }, { fetchImpl: fakeFetch });

    expect(requested).toEqual([
      'https://code.mosetta.org/platform/modules.json',
      'https://cdn.example.com/shop/modules.json',
    ]);
    expect([...result.releasedIds].sort()).toEqual([
      '_ns_package_t_package_n_react_v_19_0_0',
      '_ns_platform_t_component_n_root_v_1_0_0',
      '_ns_shop_t_component_n_card_v_2_0_0',
    ]);
    expect(result.catalog['_ns_shop_t_component_n_card_v_2_0_0']?.provider).toBe('shop');

    await expect(fetchTileHostCatalogs(
      { broken: 'https://broken.example.com/' },
      { fetchImpl: fakeFetch },
    )).rejects.toThrow(/answered 404/);
  });

  it('builds mosetta-spa-v1 config and valid catch-all SPA shell HTML', () => {
    expect(parseProjectLanguages({ languages: ['RU', 'en', 'ru'], defaultLanguage: 'en' })).toEqual({
      languages: ['en', 'ru'],
      defaultLanguage: 'en',
    });

    const cfg = buildSpaConfig({
      tileHosts: { platform: 'https://code.mosetta.org/platform/' },
      pages: [
        { name: 'home', json: { pattern: '/', meta: { title: 'Home' } } },
        { name: 'product', json: { pattern: '/products/{slug}', meta: { title: 'Product' } } },
      ],
      languages: { languages: ['en', 'de'], defaultLanguage: 'en' },
    });
    expect(cfg).toEqual({
      format: SPA_CONFIG_FORMAT,
      tileHosts: { platform: 'https://code.mosetta.org/platform/' },
      pages: [
        { name: 'home', pattern: '/', title: 'Home' },
        { name: 'product', pattern: '/products/{slug}', title: 'Product' },
      ],
      languages: { languages: ['en', 'de'], defaultLanguage: 'en' },
    });

    const html = renderSpaShellHtml({
      title: 'Demo Store',
      tileHosts: cfg.tileHosts,
      pages: cfg.pages,
      languages: cfg.languages,
    });
    expect(html).toContain('id="mosettaSpaConfig"');
    expect(html).toContain('"format":"mosetta-spa-v1"');
    expect(html).toContain('history.pushState');
    expect(html).toContain('popstate');
    expect(html).toContain('globalThis.__mosetta__');
    expect(html).toContain('__mosetta_doc');

    const scriptBody = extractInlineScript(html);
    expect(() => new vm.Script(scriptBody)).not.toThrow();
  });
});

describe('staticBuild integration for showcase, tileHosts, and --spa', () => {
  const fileSystem = new NodeFileSystem();
  const frameworkDir = packageDirOf(fileSystem, frameworkFileOf('@mosetta/build'));

  it('emits automatic palette showcase dist/public/index.html unless suppressed or owned by an index page', async () => {
    const engine = await createEsbuildEngine();
    const root = createFixtureProject({ brand: 'acme-palette' });
    const outDir = makeTempDir('mosetta-out-showcase-');

    const built = await staticBuild(root, {
      outDir,
      fileSystem,
      engine,
      frameworkDir,
      quiet: true,
      releasedSource: 'https://code.mosetta.org/platform/modules.json',
    });

    expect(built.showcase).toBe(true);
    expect(built.spa).toBe(false);
    const indexPath = path.join(outDir, 'public', 'index.html');
    expect(fs.existsSync(indexPath)).toBe(true);
    const html = fs.readFileSync(indexPath, 'utf8');
    expect(html).toContain('id="showcaseConfig"');
    expect(html).toContain('https://code.mosetta.org/platform/');
    expect(html).toContain('Copy Palette URL');

    // --no-showcase suppresses dist/public/index.html
    const outNoShowcase = makeTempDir('mosetta-out-no-showcase-');
    const suppressed = await staticBuild(root, {
      outDir: outNoShowcase,
      fileSystem,
      engine,
      frameworkDir,
      quiet: true,
      showcase: false,
    });
    expect(suppressed.showcase).toBe(false);
    expect(fs.existsSync(path.join(outNoShowcase, 'public', 'index.html'))).toBe(false);

    // Site with an `index` page keeps its own rendered index.html
    const siteRoot = createFixtureProject({
      brand: 'acme-site',
      pages: {
        index: {
          id: 'root',
          name: 'index',
          pattern: '/',
          meta: { title: 'Real Index Page' },
          reference: '_ns_acme-site_t_component_n_banner_v_1_0_0',
          children: [],
        },
      },
    });
    const outSite = makeTempDir('mosetta-out-site-index-');
    const siteBuilt = await staticBuild(siteRoot, {
      outDir: outSite,
      fileSystem,
      engine,
      frameworkDir,
      quiet: true,
    });
    expect(siteBuilt.showcase).toBe(false);
    const siteIndex = fs.readFileSync(path.join(outSite, 'public', 'index.html'), 'utf8');
    expect(siteIndex).toContain('Real Index Page');
    expect(siteIndex).not.toContain('id="showcaseConfig"');
  });

  it('supports mosetta build --spa with external tileHosts, spa-config.json, catch-all index.html, and no dist/private/', async () => {
    const engine = await createEsbuildEngine();
    const root = createFixtureProject({
      brand: 'shop-spa',
      tileHosts: {
        platform: 'https://code.mosetta.org/platform',
      },
      languages: { languages: ['en', 'fr'], defaultLanguage: 'en' },
      withServerSide: true,
      pages: {
        home: {
          id: 'home-root',
          name: 'home',
          pattern: '/',
          meta: { title: 'Shop Home' },
          reference: '_ns_shop-spa_t_component_n_banner_v_1_0_0',
          children: [],
        },
        catalog: {
          id: 'catalog-root',
          name: 'catalog',
          pattern: '/catalog',
          meta: { title: 'Catalog' },
          reference: '_ns_shop-spa_t_component_n_banner_v_1_0_0',
          children: [],
        },
        product: {
          id: 'product-root',
          name: 'product',
          pattern: '/products/{slug}',
          meta: { title: 'Product Detail' },
          reference: '_ns_shop-spa_t_component_n_banner_v_1_0_0',
          children: [],
        },
      },
    });

    const fetchedUrls: string[] = [];
    const fakeFetch: typeof fetch = (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      fetchedUrls.push(url);
      if (url === 'https://code.mosetta.org/platform/modules.json') {
        return Promise.resolve(Response.json([
          { id: '_ns_package_t_package_n_react_v_19_0_0', reference: { type: 'package' } },
        ]));
      }
      if (url === 'https://cdn.example.com/extras/modules.json') {
        return Promise.resolve(Response.json([
          { id: '_ns_extras_t_component_n_badge_v_1_0_0', reference: { type: 'component' } },
        ]));
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    };

    const outDir = makeTempDir('mosetta-out-spa-');
    const result = await staticBuild(root, {
      outDir,
      fileSystem,
      engine,
      frameworkDir,
      quiet: true,
      spa: true,
      tileHosts: ['extras=https://cdn.example.com/extras'],
      fetchImpl: fakeFetch,
    });

    expect(result.spa).toBe(true);
    expect(result.showcase).toBe(false);
    expect(result.pages).toBe(3);
    expect(fetchedUrls).toEqual([
      'https://code.mosetta.org/platform/modules.json',
      'https://cdn.example.com/extras/modules.json',
    ]);

    // No dist/private/ emitted in --spa mode
    expect(fs.existsSync(path.join(outDir, 'private'))).toBe(false);

    // dist/public/ contains local modules, modules.json, pages.json, spa-config.json, and catch-all index.html
    expect(fs.existsSync(path.join(outDir, 'public', 'modules.json'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'public', 'pages.json'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'public', 'spa-config.json'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'public', 'index.html'))).toBe(true);

    const spaConfig = JSON.parse(fs.readFileSync(path.join(outDir, 'public', 'spa-config.json'), 'utf8'));
    expect(spaConfig).toEqual({
      format: 'mosetta-spa-v1',
      tileHosts: {
        platform: 'https://code.mosetta.org/platform/',
        extras: 'https://cdn.example.com/extras/',
      },
      pages: expect.arrayContaining([
        { name: 'home', pattern: '/', title: 'Shop Home' },
        { name: 'catalog', pattern: '/catalog', title: 'Catalog' },
        { name: 'product', pattern: '/products/{slug}', title: 'Product Detail' },
      ]),
      languages: { languages: ['en', 'fr'], defaultLanguage: 'en' },
    });

    const pagesJson = JSON.parse(fs.readFileSync(path.join(outDir, 'public', 'pages.json'), 'utf8'));
    expect(pagesJson.map((p: { pattern: string }) => p.pattern).sort()).toEqual(['/', '/catalog', '/products/{slug}']);

    const indexHtml = fs.readFileSync(path.join(outDir, 'public', 'index.html'), 'utf8');
    expect(indexHtml).toContain('id="mosettaSpaConfig"');
    expect(indexHtml).toContain('https://code.mosetta.org/platform/');
    expect(indexHtml).toContain('https://cdn.example.com/extras/');
  });

  it('merges external tileHosts module IDs into released so hosted packages are not rebuilt locally', async () => {
    const engine = await createEsbuildEngine();
    const root = makeTempDir('mosetta-tilehosts-released-');
    fs.writeFileSync(path.join(root, 'package.json'), `${JSON.stringify({
      name: 'host-consumer',
      version: '1.0.0',
      private: true,
      dependencies: { 'hosted-lib': '1.0.0' },
    }, null, 2)}\n`);
    fs.writeFileSync(path.join(root, 'package-lock.json'), `${JSON.stringify({
      name: 'host-consumer',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: {
        '': { name: 'host-consumer', version: '1.0.0', dependencies: { 'hosted-lib': '1.0.0' } },
        'node_modules/hosted-lib': { version: '1.0.0' },
      },
    }, null, 2)}\n`);
    fs.writeFileSync(path.join(root, 'mosetta.json'), `${JSON.stringify({
      type: 'library',
      brand: 'host-consumer',
      tileHosts: ['https://cdn.example.com/shared'],
    }, null, 2)}\n`);

    const depDir = path.join(root, 'node_modules', 'hosted-lib');
    fs.mkdirSync(depDir, { recursive: true });
    fs.writeFileSync(path.join(depDir, 'package.json'), `${JSON.stringify({
      name: 'hosted-lib',
      version: '1.0.0',
      type: 'module',
      exports: { '.': './index.js' },
    }, null, 2)}\n`);
    fs.writeFileSync(path.join(depDir, 'index.js'), 'export const greeting = "from-hosted-lib";\n');

    const tileDir = path.join(root, 'tiles', 'card');
    fs.mkdirSync(tileDir, { recursive: true });
    fs.writeFileSync(path.join(tileDir, 'card.component.tsx'), [
      'import { greeting } from \'hosted-lib\';',
      'export default {',
      '  Component() { return greeting; },',
      '  defaultSettings() { return { label: greeting }; },',
      '};',
      '',
    ].join('\n'));

    const depId = '_ns_package_t_package_n_hosted-lib_v_1_0_0';
    const fakeFetch: typeof fetch = (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://cdn.example.com/shared/modules.json') {
        return Promise.resolve(Response.json([
          { id: depId, reference: { type: 'package', specifier: 'hosted-lib', version: '1.0.0' } },
        ]));
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    };

    const outDir = makeTempDir('mosetta-out-released-merge-');
    const built = await staticBuild(root, {
      outDir,
      fileSystem,
      engine,
      frameworkDir,
      quiet: true,
      fetchImpl: fakeFetch,
    });

    expect(built.showcase).toBe(true);
    const localModules = JSON.parse(fs.readFileSync(path.join(outDir, 'public', 'modules.json'), 'utf8')) as { id: string }[];
    expect(localModules.some((m) => m.id === depId)).toBe(false);
    expect(fs.existsSync(path.join(outDir, 'public', 'modules', depId))).toBe(false);

    // Non-SPA build with external tileHosts still emits spa-config.json and passes tileHostBases to showcase
    const spaConfig = JSON.parse(fs.readFileSync(path.join(outDir, 'public', 'spa-config.json'), 'utf8'));
    expect(spaConfig.format).toBe('mosetta-spa-v1');
    expect(spaConfig.tileHosts).toEqual({ shared: 'https://cdn.example.com/shared/' });
    const showcaseHtml = fs.readFileSync(path.join(outDir, 'public', 'index.html'), 'utf8');
    expect(showcaseHtml).toContain('https://cdn.example.com/shared/');
  });
});
