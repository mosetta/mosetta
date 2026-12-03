import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { packageDirOf } from '../../build/src/packagesResolver.mjs';
import { createEsbuildEngine } from '../../cli/src/esbuildEngine.mjs';
import { NodeFileSystem } from '../../cli/src/host/nodeFileSystem.mjs';
import { EMBEDDED_NAMING_SCRIPT } from '../../cli/src/namingSnippet.mjs';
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

const LEGACY_NS_RE = new RegExp(['', 'ns', ''].join('_'));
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
  pkgName?: string;
  languages?: { languages: string[]; defaultLanguage?: string };
  pages?: Record<string, Record<string, unknown>>;
  withServerSide?: boolean;
} = {}): string {
  const pkgName = options.pkgName ?? '@acme/demo-shop';
  const dir = makeTempDir('mosetta-spa-showcase-');
  fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify({
    name: pkgName,
    version: '1.0.0',
    private: true,
    exports: { './banner': './tiles/banner/banner.component.tsx' },
    mosetta: { title: pkgName },
    dependencies: {},
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'package-lock.json'), `${JSON.stringify({
    name: pkgName,
    version: '1.0.0',
    lockfileVersion: 3,
    packages: {
      '': { name: pkgName, version: '1.0.0', dependencies: {} },
    },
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
  it('normalizes tileHost bases from released URLs (scoped & unscoped) and host lists', () => {
    expect(toTileHostBase('https://code.mosetta.org/projects/platform/index.json')).toBe('https://code.mosetta.org/projects/platform/');
    expect(toTileHostBase('https://cdn.example.com/shop')).toBe('https://cdn.example.com/shop/');
    expect(toTileHostBase('https://api.mosetta.org/v1/palettes/acme/released')).toBe('https://code.mosetta.org/projects/platform/');
    expect(toTileHostBase('https://api.mosetta.org/v1/palettes/@acme/shop/released')).toBe('https://code.mosetta.org/projects/platform/');
    expect(toTileHostBase('/local/file/index.json')).toBeNull();
    expect(normalizeTileHostBases([
      'https://code.mosetta.org/projects/platform/index.json',
      'https://code.mosetta.org/projects/platform/',
      'https://cdn.example.com/shop',
    ])).toEqual([
      'https://code.mosetta.org/projects/platform/',
      'https://cdn.example.com/shop/',
    ]);
  });

  it('emits valid self-contained showcase HTML with canonical naming, escaped config, loader, settings editor, and Copy Palette URL', () => {
    const html = renderShowcaseHtml({
      title: 'Acme </script> Kit',
      brand: '@acme/kit',
      tileHostBases: ['https://code.mosetta.org/projects/platform/index.json'],
    });
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('Copy Palette URL');
    expect(html).toContain('id="tileSearch"');
    expect(html).toContain('id="resetSettingsBtn"');
    expect(html).toContain('globalThis.__mosetta__');
    expect(html).toContain('https://code.mosetta.org/projects/platform/');
    expect(html).not.toContain('Acme </script> Kit');
    expect(safeInlineJson({ x: '</script>' })).not.toContain('</script>');

    const scriptBody = extractInlineScript(html);
    expect(() => new vm.Script(scriptBody)).not.toThrow();
    expect(scriptBody).not.toMatch(LEGACY_NS_RE);
    expect(scriptBody).not.toContain('/modules/');
    expect(scriptBody).toContain('cssScopeClass');
  });
});

describe('tileHosts resolution, catalog fetching, and SPA shell generation', () => {
  it('resolves tileHosts from records, arrays, and CLI --tile-host flags', () => {
    expect(parseTileHostFlag('https://cdn.example.com/ui')).toEqual({
      key: null,
      url: 'https://cdn.example.com/ui/',
    });
    expect(parseTileHostFlag('shop=https://cdn.example.com/shop/index.json')).toEqual({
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

  it('fetches index.json + manifests from external tileHosts and collects canonical released IDs', async () => {
    const requested: string[] = [];
    const fakeFetch: typeof fetch = (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requested.push(url);
      if (url === 'https://code.mosetta.org/projects/platform/index.json') {
        return Promise.resolve(Response.json({
          version: 1,
          palettes: { '@mosetta/platform': { latest: '1.0.0', versions: ['1.0.0'] } },
        }));
      }
      if (url === 'https://code.mosetta.org/projects/platform/deps/index.json') {
        return Promise.resolve(Response.json({
          version: 1,
          entries: { 'deps/react@19.0.0': { id: 'deps/react@19.0.0', reference: { type: 'package' } } },
        }));
      }
      if (url === 'https://code.mosetta.org/projects/platform/@mosetta/platform@1.0.0/manifest.json') {
        return Promise.resolve(Response.json({
          version: 1,
          pkg: '@mosetta/platform',
          release: '1.0.0',
          entities: [{ id: '@mosetta/platform@1.0.0/root/component', reference: { type: 'component' } }],
        }));
      }
      if (url === 'https://cdn.example.com/shop/index.json') {
        return Promise.resolve(Response.json({
          version: 1,
          palettes: { '@acme/shop': { latest: '2.0.0', versions: ['2.0.0'] } },
        }));
      }
      if (url === 'https://cdn.example.com/shop/deps/index.json') {
        return Promise.resolve(new Response('not found', { status: 404 }));
      }
      if (url === 'https://cdn.example.com/shop/@acme/shop@2.0.0/manifest.json') {
        return Promise.resolve(Response.json({
          version: 1,
          pkg: '@acme/shop',
          release: '2.0.0',
          entities: [{ id: '@acme/shop@2.0.0/card/component', reference: { type: 'component' } }],
        }));
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    };

    const result = await fetchTileHostCatalogs({
      platform: 'https://code.mosetta.org/projects/platform/',
      shop: 'https://cdn.example.com/shop/',
    }, { fetchImpl: fakeFetch });

    expect(requested).toContain('https://code.mosetta.org/projects/platform/index.json');
    expect(requested).toContain('https://cdn.example.com/shop/index.json');
    expect([...result.releasedIds].sort()).toEqual([
      '@acme/shop@2.0.0/__palette__/distribution',
      '@acme/shop@2.0.0/card/component',
      '@mosetta/platform@1.0.0/__palette__/distribution',
      '@mosetta/platform@1.0.0/root/component',
      'deps/react@19.0.0',
    ]);
    expect(result.catalog['@acme/shop@2.0.0/card/component']?.provider).toBe('shop');

    await expect(fetchTileHostCatalogs(
      { broken: 'https://broken.example.com/' },
      { fetchImpl: fakeFetch },
    )).rejects.toThrow(/answered 404/);
  });

  it('builds mosetta-spa-v1 config and valid catch-all SPA shell HTML without legacy ns or modules paths', () => {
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
    expect(scriptBody).not.toMatch(LEGACY_NS_RE);
    expect(scriptBody).not.toContain('/modules/');
  });

  it('canonicalizes shorthand blueprint refs (<pkg>@<ver>/<tile>) in SPA shell and showcase runtime loaders via node:vm', async () => {
    const createFakeDom = (
      startHref: string,
      inlineCfgId: string,
      inlineCfgObj: unknown,
      targetGlobal: Record<string, unknown>,
    ) => {
      const requestedScripts: string[] = [];
      const requestedStyles: string[] = [];
      const makeEl = (tag: string) => {
        const listeners: Record<string, (() => void)[]> = {};
        return {
          tagName: tag.toUpperCase(),
          src: '',
          href: '',
          rel: '',
          async: false,
          crossOrigin: '',
          integrity: '',
          style: { cssText: '' },
          className: '',
          textContent: '',
          innerHTML: '',
          id: '',
          name: '',
          type: '',
          value: '',
          disabled: false,
          checked: false,
          appendChild(child: unknown) {
            return child;
          },
          remove() { /* noop */ },
          hasAttribute() {
            return false;
          },
          getAttribute() {
            return null;
          },
          setAttribute() { /* noop */ },
          closest() {
            return null;
          },
          addEventListener(ev: string, fn: () => void) {
            (listeners[ev] = listeners[ev] || []).push(fn);
          },
          _trigger(ev: string) {
            for (const fn of listeners[ev] || []) fn();
          },
        };
      };
      const rootEl = makeEl('div');
      const titleEl = makeEl('h1');
      const countEl = makeEl('span');
      const listEl = makeEl('div');
      const metaBarEl = makeEl('div');
      const previewEl = makeEl('div');
      const editorEl = makeEl('div');
      const cfgEl = { textContent: JSON.stringify(inlineCfgObj) };
      const byId: Record<string, unknown> = {
        root: rootEl,
        [inlineCfgId]: cfgEl,
        paletteTitle: titleEl,
        tileCount: countEl,
        tileList: listEl,
        tileMetaBar: metaBarEl,
        previewCanvas: previewEl,
        editorBody: editorEl,
      };
      const head = {
        appendChild(node: ReturnType<typeof makeEl>) {
          if (node.tagName === 'SCRIPT') {
            requestedScripts.push(node.src);
            const g = (targetGlobal.__mosetta__ ?? {}) as Record<string, unknown>;
            targetGlobal.__mosetta__ = g;
            const pathPart = new URL(node.src).pathname.replace(/^\//, '').replace(/\.js$/, '');
            if (pathPart === '@acme/shop@1.2.3/forms/button/button.component') {
              g['@acme/shop@1.2.3/forms/button/component'] = [
                (_req: unknown, exp: Record<string, unknown>) => {
                  exp.default = {
                    ok: true,
                    mount: () => ({ render: () => undefined, unmount: () => undefined }),
                  };
                },
                [],
              ];
            } else if (pathPart === 'deps/react@19.2.0/react@19.2.0') {
              g['deps/react@19.2.0'] = [
                (_req: unknown, exp: Record<string, unknown>) => {
                  exp.createElement = () => ({});
                },
                [],
              ];
            } else if (pathPart === 'deps/react-dom@19.2.0/client') {
              g['deps/react-dom@19.2.0/client'] = [
                (_req: unknown, exp: Record<string, unknown>) => {
                  exp.createRoot = () => ({ render: () => undefined, unmount: () => undefined });
                },
                [],
              ];
            } else if (pathPart === 'deps/@mosetta/react@1.0.0/react@1.0.0') {
              g['deps/@mosetta/react@1.0.0'] = [
                (_req: unknown, exp: Record<string, unknown>) => {
                  exp.DefaultRootComponent = () => null;
                },
                [],
              ];
            }
            queueMicrotask(() => node._trigger('load'));
          } else if (node.tagName === 'LINK') {
            requestedStyles.push(node.href);
            queueMicrotask(() => node._trigger('load'));
          }
          return node;
        },
      };
      const doc = {
        head,
        documentElement: head,
        body: makeEl('body'),
        title: '',
        createElement: makeEl,
        getElementById: (id: string) => byId[id] ?? null,
        querySelector: () => null,
        addEventListener: () => undefined,
      };
      return { requestedScripts, requestedStyles, doc, startUrl: new URL(startHref) };
    };

    // 1. SPA shell HTML with shorthand blueprint ref in pages.json and full ID in modules.json
    const spaHtml = renderSpaShellHtml({
      title: 'SPA Canonical',
      pages: [{ name: 'home', pattern: '/', title: 'Home' }],
    });
    const spaScript = extractInlineScript(spaHtml);
    const spaContext: Record<string, unknown> = {};
    const spaDom = createFakeDom('https://spa.example/', 'mosettaSpaConfig', {
      format: SPA_CONFIG_FORMAT,
      tileHosts: {},
      pages: [{ name: 'home', pattern: '/', title: 'Home' }],
      languages: { languages: ['en'], defaultLanguage: 'en' },
    }, spaContext);
    const spaFetch = (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/pages.json')) {
        return Promise.resolve(Response.json([
          { id: 'home', pattern: '/', reference: '@acme/shop@1.2.3/forms/button', children: [] },
        ]));
      }
      if (url.endsWith('/index.json')) {
        return Promise.resolve(Response.json({
          version: 1,
          palettes: { '@acme/shop': { latest: '1.2.3', versions: ['1.2.3'] } },
        }));
      }
      if (url.endsWith('/@acme/shop@1.2.3/manifest.json')) {
        return Promise.resolve(Response.json({
          version: 1,
          pkg: '@acme/shop',
          release: '1.2.3',
          entities: [
            {
              id: '@acme/shop@1.2.3/forms/button/component',
              reference: { type: 'component', namespace: '@acme/shop', name: 'forms/button', version: '1.2.3' },
              dependencies: [],
              assets: ['button.styles.css'],
            },
          ],
        }));
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    };
    Object.assign(spaContext, {
      URL,
      URLSearchParams,
      Map,
      Set,
      Promise,
      Object,
      Array,
      JSON,
      String,
      Number,
      Boolean,
      Error,
      Math,
      setTimeout,
      clearTimeout,
      location: spaDom.startUrl,
      document: spaDom.doc,
      history: { pushState: () => undefined, replaceState: () => undefined },
      Response,
      fetch: spaFetch,
      addEventListener: () => undefined,
      scrollTo: () => undefined,
    });
    spaContext.window = spaContext;
    spaContext.globalThis = spaContext;
    vm.runInNewContext(spaScript, spaContext);
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 5));
    expect(spaDom.requestedScripts).toEqual(['https://spa.example/@acme/shop@1.2.3/forms/button/button.component.js']);
    expect(spaDom.requestedStyles).toEqual(['https://spa.example/@acme/shop@1.2.3/forms/button/button.styles.css']);
    const spaHolder = spaContext.__mosettaModules__ as { getModule: (ref: string) => { error?: unknown; module?: unknown } };
    expect(spaHolder.getModule('@acme/shop@1.2.3/forms/button')?.error).toBeUndefined();
    expect(spaHolder.getModule('@acme/shop@1.2.3/forms/button')?.module).toBeDefined();
    expect(spaHolder.getModule('@acme/shop@1.2.3/forms/button/component')?.module).toBeDefined();

    // 2. Showcase HTML with shorthand blueprint ref passed to __mosettaModules__.loadModule
    const showcaseHtml = renderShowcaseHtml({ title: 'Showcase Canonical', brand: '@acme/shop' });
    const showcaseScript = extractInlineScript(showcaseHtml);
    const scContext: Record<string, unknown> = {};
    const scDom = createFakeDom(
      'https://showcase.example/',
      'showcaseConfig',
      { title: 'Showcase Canonical', brand: '@acme/shop' },
      scContext,
    );
    const scFetch = (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/index.json')) {
        return Promise.resolve(Response.json({
          version: 1,
          palettes: { '@acme/shop': { latest: '1.2.3', versions: ['1.2.3'] } },
        }));
      }
      if (url.endsWith('/@acme/shop@1.2.3/manifest.json')) {
        return Promise.resolve(Response.json({
          version: 1,
          pkg: '@acme/shop',
          release: '1.2.3',
          entities: [
            {
              id: '@acme/shop@1.2.3/forms/button/component',
              reference: { type: 'component', namespace: '@acme/shop', name: 'forms/button', version: '1.2.3' },
              dependencies: [],
              assets: ['button.styles.css'],
            },
            { id: 'deps/react@19.2.0', reference: { type: 'package' } },
            { id: 'deps/react-dom@19.2.0/client', reference: { type: 'package' } },
            { id: 'deps/@mosetta/react@1.0.0', reference: { type: 'package' } },
          ],
        }));
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    };
    Object.assign(scContext, {
      URL,
      URLSearchParams,
      Map,
      Set,
      Promise,
      Object,
      Array,
      JSON,
      String,
      Number,
      Boolean,
      Error,
      Math,
      setTimeout,
      clearTimeout,
      location: scDom.startUrl,
      document: scDom.doc,
      history: { pushState: () => undefined, replaceState: () => undefined },
      Response,
      fetch: scFetch,
      addEventListener: () => undefined,
    });
    scContext.window = scContext;
    scContext.globalThis = scContext;
    vm.runInNewContext(showcaseScript, scContext);
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 5));
    const scHolder = scContext.__mosettaModules__ as { loadModule: (ref: string) => Promise<{ module?: unknown; error?: unknown }> };
    const loadedItem = await scHolder.loadModule('@acme/shop@1.2.3/forms/button');
    expect(loadedItem.error).toBeUndefined();
    expect(loadedItem.module).toBeDefined();
    expect(scDom.requestedScripts).toContain('https://showcase.example/@acme/shop@1.2.3/forms/button/button.component.js');
    expect(scDom.requestedScripts).not.toContain('https://showcase.example/@acme/shop@1.2.3/forms/button.js');
  });

  it('keeps pkg vs pkg/index distinct and parses <pkgName>@<ver>.js vs index.js in EMBEDDED_NAMING_SCRIPT', () => {
    const ctx: Record<string, unknown> = { URL, Map, Set, String, Array, Boolean };
    vm.runInNewContext(EMBEDDED_NAMING_SCRIPT, ctx);
    const naming = ctx.__mNaming as {
      canonicalDepSpecifier: (s: string) => string;
      depAliasesOf: (id: string) => string[];
      parseDepArtifactPath: (p: string) => { id: string; ext: string } | null;
      extractModuleMatch: (url: string) => { id: string; root: string } | null;
    };

    expect(naming.canonicalDepSpecifier('pkg')).toBe('pkg');
    expect(naming.canonicalDepSpecifier('pkg/index')).toBe('pkg/index');
    expect(naming.canonicalDepSpecifier('pkg/index.js')).toBe('pkg/index');
    expect(naming.canonicalDepSpecifier('highlight.js')).toBe('highlight.js');

    expect(naming.depAliasesOf('deps/pkg@1.0.0')).toEqual(['deps/pkg@1.0.0']);
    expect(naming.depAliasesOf('deps/pkg@1.0.0/index')).toEqual(['deps/pkg@1.0.0/index', 'deps/pkg@1.0.0/index.js']);

    expect(naming.extractModuleMatch('https://cdn.example/p/deps/react@19.2.0/react@19.2.0.js')).toEqual({
      id: 'deps/react@19.2.0',
      root: 'https://cdn.example/p/',
    });
    expect(naming.extractModuleMatch('https://cdn.example/p/deps/@mosetta/runtime@0.0.44/runtime@0.0.44.js')).toEqual({
      id: 'deps/@mosetta/runtime@0.0.44',
      root: 'https://cdn.example/p/',
    });
    expect(naming.extractModuleMatch('https://cdn.example/p/deps/react@19.2.0/index.js')).toEqual({
      id: 'deps/react@19.2.0/index',
      root: 'https://cdn.example/p/',
    });
    expect(naming.extractModuleMatch('https://cdn.example/p/deps/react@19.2.0/index.json')).toBeNull();
    expect(naming.parseDepArtifactPath('deps/react@19.2.0/react@19.2.0.js')?.id).toBe('deps/react@19.2.0');
  });
});

describe('staticBuild integration for showcase, tileHosts, and --spa', () => {
  const fileSystem = new NodeFileSystem();
  const frameworkDir = packageDirOf(fileSystem, frameworkFileOf('@mosetta/build'));

  it('emits automatic palette showcase dist/public/index.html unless suppressed or owned by an index page', async () => {
    const engine = await createEsbuildEngine();
    const root = createFixtureProject({ pkgName: '@acme/palette' });
    const outDir = makeTempDir('mosetta-out-showcase-');

    const built = await staticBuild(root, {
      outDir,
      fileSystem,
      engine,
      frameworkDir,
      quiet: true,
      releasedSource: 'https://code.mosetta.org/projects/platform/index.json',
    });

    expect(built.showcase).toBe(true);
    expect(built.spa).toBe(false);
    const indexPath = path.join(outDir, 'public', 'index.html');
    expect(fs.existsSync(indexPath)).toBe(true);
    const html = fs.readFileSync(indexPath, 'utf8');
    expect(html).toContain('id="showcaseConfig"');
    expect(html).toContain('https://code.mosetta.org/projects/platform/');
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
      pkgName: 'acme-site',
      pages: {
        index: {
          id: 'root',
          name: 'index',
          pattern: '/',
          meta: { title: 'Real Index Page' },
          reference: 'acme-site@1.0.0/banner',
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
      pkgName: 'shop-spa',
      languages: { languages: ['en', 'fr'], defaultLanguage: 'en' },
      withServerSide: true,
      pages: {
        home: {
          id: 'home-root',
          name: 'home',
          pattern: '/',
          meta: { title: 'Shop Home' },
          reference: 'shop-spa@1.0.0/banner',
          children: [],
        },
        catalog: {
          id: 'catalog-root',
          name: 'catalog',
          pattern: '/catalog',
          meta: { title: 'Catalog' },
          reference: 'shop-spa@1.0.0/banner',
          children: [],
        },
        product: {
          id: 'product-root',
          name: 'product',
          pattern: '/products/{slug}',
          meta: { title: 'Product Detail' },
          reference: 'shop-spa@1.0.0/banner',
          children: [],
        },
      },
    });

    const fetchedUrls: string[] = [];
    const fakeFetch: typeof fetch = (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      fetchedUrls.push(url);
      if (url === 'https://code.mosetta.org/projects/platform/index.json') {
        return Promise.resolve(Response.json({ version: 1, palettes: {} }));
      }
      if (url === 'https://code.mosetta.org/projects/platform/deps/index.json') {
        return Promise.resolve(Response.json({
          version: 1,
          entries: { 'deps/react@19.0.0': { id: 'deps/react@19.0.0', reference: { type: 'package' } } },
        }));
      }
      if (url === 'https://cdn.example.com/extras/index.json') {
        return Promise.resolve(Response.json({
          version: 1,
          palettes: { '@acme/extras': { latest: '1.0.0', versions: ['1.0.0'] } },
        }));
      }
      if (url === 'https://cdn.example.com/extras/@acme/extras@1.0.0/manifest.json') {
        return Promise.resolve(Response.json({
          version: 1,
          pkg: '@acme/extras',
          release: '1.0.0',
          entities: [{ id: '@acme/extras@1.0.0/badge/component', reference: { type: 'component' } }],
        }));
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
      tileHosts: ['platform=https://code.mosetta.org/projects/platform', 'extras=https://cdn.example.com/extras'],
      fetchImpl: fakeFetch,
    });

    expect(result.spa).toBe(true);
    expect(result.showcase).toBe(false);
    expect(result.pages).toBe(3);
    expect(fetchedUrls).toContain('https://code.mosetta.org/projects/platform/index.json');
    expect(fetchedUrls).toContain('https://cdn.example.com/extras/index.json');

    // No dist/private/ emitted in --spa mode
    expect(fs.existsSync(path.join(outDir, 'private'))).toBe(false);

    // dist/public/ contains local modules, index.json, pages.json, spa-config.json, and catch-all index.html
    expect(fs.existsSync(path.join(outDir, 'public', 'index.json'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'public', 'pages.json'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'public', 'spa-config.json'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'public', 'index.html'))).toBe(true);

    const spaConfig = JSON.parse(fs.readFileSync(path.join(outDir, 'public', 'spa-config.json'), 'utf8'));
    expect(spaConfig).toEqual({
      format: 'mosetta-spa-v1',
      tileHosts: {
        platform: 'https://code.mosetta.org/projects/platform/',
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
    expect(indexHtml).toContain('https://code.mosetta.org/projects/platform/');
    expect(indexHtml).toContain('https://cdn.example.com/extras/');
  });

  it('merges external tileHosts module IDs into released so hosted packages are not rebuilt locally', async () => {
    const engine = await createEsbuildEngine();
    const root = makeTempDir('mosetta-tilehosts-released-');
    fs.writeFileSync(path.join(root, 'package.json'), `${JSON.stringify({
      name: 'host-consumer',
      version: '1.0.0',
      private: true,
      exports: { './card': './tiles/card/card.component.tsx' },
      mosetta: { title: 'Host Consumer' },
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

    const depId = 'deps/hosted-lib@1.0.0';
    const fakeFetch: typeof fetch = (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://cdn.example.com/shared/index.json') {
        return Promise.resolve(Response.json({ version: 1, palettes: {} }));
      }
      if (url === 'https://cdn.example.com/shared/deps/index.json') {
        return Promise.resolve(Response.json({
          version: 1,
          entries: {
            [depId]: { id: depId, reference: { type: 'package', specifier: 'hosted-lib', version: '1.0.0' } },
          },
        }));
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
      tileHosts: ['https://cdn.example.com/shared'],
      fetchImpl: fakeFetch,
    });

    expect(built.showcase).toBe(true);
    const localManifest = JSON.parse(
      fs.readFileSync(path.join(outDir, 'public', 'host-consumer@1.0.0', 'manifest.json'), 'utf8'),
    ) as { entities: { id: string }[] };
    expect(localManifest.entities.some((m) => m.id === depId)).toBe(false);
    expect(fs.existsSync(path.join(outDir, 'public', 'deps', 'hosted-lib@1.0.0'))).toBe(false);

    // Non-SPA build with external tileHosts still emits spa-config.json and passes tileHostBases to showcase
    const spaConfig = JSON.parse(fs.readFileSync(path.join(outDir, 'public', 'spa-config.json'), 'utf8'));
    expect(spaConfig.format).toBe('mosetta-spa-v1');
    expect(spaConfig.tileHosts).toEqual({ shared: 'https://cdn.example.com/shared/' });
    const showcaseHtml = fs.readFileSync(path.join(outDir, 'public', 'index.html'), 'utf8');
    expect(showcaseHtml).toContain('https://cdn.example.com/shared/');
  });
});
