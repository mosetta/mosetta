import { describe, expect, it } from 'vitest';
import { alignSharedDepId } from '../src/bootstrap';
import { addSources, canonicalCatalogId, collectTreeRefs, lookupCatalogEntry, TileCatalogIndex, withSlash } from '../src/bootstrapCatalog';
import type { ITileDescriptor } from '../src/bootstrapCatalog';
import { StylesheetInjector } from '../src/bootstrapStyles';
import { createModuleLoader } from '../src/loader.js';

describe('bootstrapCatalog helpers', () => {
  it('normalizes trailing slashes and resolves provider source bases', () => {
    expect(withSlash('https://site.test/app')).toBe('https://site.test/app/');
    expect(withSlash('https://site.test/app/')).toBe('https://site.test/app/');

    const sources: Record<string, string> = {};
    addSources(sources, { kit: '/kit', cdn: 'https://cdn.example/p' }, 'https://site.test/app/');
    expect(sources).toEqual({
      kit: 'https://site.test/kit/',
      cdn: 'https://cdn.example/p/',
    });
  });

  it('collects eager and inherited lazy references from a page tree with first-occurrence priority', () => {
    const { bases, lazy } = collectTreeRefs({
      reference: 'root',
      children: [
        { reference: 'eager-a', children: [{ reference: 'shared' }] },
        { reference: 'lazy-parent', lazy: true, children: [{ reference: 'lazy-child' }, { reference: 'shared' }] },
      ],
    }, 'https://site.test/');

    expect([...bases.keys()]).toEqual(['root', 'eager-a', 'shared', 'lazy-parent', 'lazy-child']);
    expect([...lazy].sort()).toEqual(['lazy-child', 'lazy-parent']);
  });

  it('collects eager extension references from the mosaic envelope without duplicating tree refs', () => {
    const { bases, lazy } = collectTreeRefs({
      reference: 'root',
      children: [{ reference: 'host-tile' }],
      extensions: {
        'workbench.home.banners': [
          { reference: 'guest-banner', palette: '@acme/guest', order: 10 },
          { reference: 'host-tile', palette: '@acme/host', order: 20 },
        ],
      },
    } as Parameters<typeof collectTreeRefs>[0], 'https://site.test/');

    expect([...bases.keys()]).toEqual(['root', 'host-tile', 'guest-banner']);
    expect([...lazy]).toEqual([]);
  });

  it('aligns singleton shared dep IDs before descriptor discovery so upgraded pages avoid stale 404 lookups', () => {
    const versions = {
      shared: {
        '@mosetta/react': { singleton: true, version: '0.0.60' },
        '@mosetta/react/internal': { singleton: true, version: '0.0.60' },
        '@mosetta/ui': { singleton: true, version: '0.0.60-stage.20261213203600' },
      },
    };
    expect(alignSharedDepId('deps/@mosetta/react@0.0.60-stage.20261213213543/internal', versions))
      .toBe('deps/@mosetta/react@0.0.60/internal');
    expect(alignSharedDepId('deps/@mosetta/react@0.0.60-stage.20261213213543', versions))
      .toBe('deps/@mosetta/react@0.0.60');
    expect(alignSharedDepId('deps/@mosetta/ui@0.0.59/css/platform-theme.css', versions))
      .toBe('deps/@mosetta/ui@0.0.59/css/platform-theme.css');
    expect(alignSharedDepId('deps/unrelated@1.0.0', versions)).toBe('deps/unrelated@1.0.0');
    expect(alignSharedDepId('@mosetta/landing@0.0.43/hero/component', versions))
      .toBe('@mosetta/landing@0.0.43/hero/component');
  });
});

describe('TileCatalogIndex', () => {
  it('resolves catalog entries, provider bases, integrity-versioned URLs, and on-demand descriptor discovery', async () => {
    const modA = '@acme/ui@1.0.0/forms/card/component';
    const modB = 'acme@1.0.0/badge/component';
    const depOutside = 'deps/@acme/outside@1.2.0';
    const realmCatalog: Record<string, ITileDescriptor> = {
      [modA]: { id: modA, provider: 'kit', integrity: 'sha256-AA==', dependencies: [depOutside] },
    };
    const sources: Record<string, string> = { kit: 'https://kit.example/' };
    const placed: Record<string, string> = {};
    const fetchedUrls: string[] = [];

    const fetchImpl = ((input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      fetchedUrls.push(url);
      if (url === 'https://host.example/deps/@acme/outside@1.2.0/outside@1.2.0.json') {
        return Promise.resolve(new Response(JSON.stringify({ id: depOutside, assets: ['dep.css'] }), { status: 200 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    }) as typeof fetch;

    const index = new TileCatalogIndex({
      base: 'https://host.example/',
      realmCatalog,
      sources,
      placed,
      fetchImpl,
    });

    expect(index.sourceBaseOf(modA, 'https://host.example/')).toBe('https://kit.example/');
    expect(index.artifactUrl(modA, `${modA}.js`, 'https://host.example/'))
      .toBe('https://kit.example/@acme/ui@1.0.0/forms/card/card.component.js?v=AA');
    expect(index.artifactUrl(modA, 'card.component.js', 'https://host.example/'))
      .toBe('https://kit.example/@acme/ui@1.0.0/forms/card/card.component.js?v=AA');
    expect(index.artifactUrl('@acme/ui@1.0.0/forms/card', '@acme/ui@1.0.0/forms/card.js', 'https://host.example/'))
      .toBe('https://kit.example/@acme/ui@1.0.0/forms/card/card.component.js?v=AA');
    expect(index.artifactUrl(modA, 'card.styles.css', 'https://host.example/'))
      .toBe('https://kit.example/@acme/ui@1.0.0/forms/card/card.styles.css?v=AA');

    const closure = await index.closureOf(modA, 'https://host.example/');
    expect([...closure.keys()]).toEqual([modA, depOutside]);
    expect(placed[depOutside]).toBe('https://host.example/');
    expect(fetchedUrls).toContain('https://host.example/deps/@acme/outside@1.2.0/outside@1.2.0.json');

    await index.ensureDescriptorBeforeLoad(
      'deps/extra-dep@0.1.0',
      'https://kit.example/@acme/ui@1.0.0/forms/card/card.component.js',
    );
    expect(fetchedUrls).toContain('https://kit.example/deps/extra-dep@0.1.0/extra-dep@0.1.0.json');

    index.mergePage({
      providers: { extra: 'https://extra.example' },
      catalog: { [modB]: { id: modB, provider: 'extra' } },
    });
    expect(index.sourceBaseOf(modB, 'https://host.example/')).toBe('https://extra.example/');
  });

  it('derives importerRootOf from percent-encoded %2B build metadata and %40 scoped parentUrl without fallback or root corruption', async () => {
    const requested: string[] = [];
    const fetchImpl = ((input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requested.push(url);
      return Promise.resolve(new Response(JSON.stringify({ id: 'ok', assets: [] }), { status: 200 }));
    }) as typeof fetch;

    const index = new TileCatalogIndex({
      base: 'https://primary.test/',
      realmCatalog: {},
      sources: {},
      placed: {},
      fetchImpl,
    });

    await index.ensureDescriptorBeforeLoad(
      'deps/helper1@1.0.0',
      'https://cdn2.test/sub/deps/pkg@1.0.0%2Bbuild.1/pkg@1.0.0%2Bbuild.1.js',
    );
    expect(requested[0]).toBe('https://cdn2.test/sub/deps/helper1@1.0.0/helper1@1.0.0.json');

    await index.ensureDescriptorBeforeLoad(
      'deps/helper2@1.0.0',
      'https://cdn2.test/sub/%40acme/kit@1.0.0/card/card.component.js',
    );
    expect(requested[1]).toBe('https://cdn2.test/sub/deps/helper2@1.0.0/helper2@1.0.0.json');

    await index.ensureDescriptorBeforeLoad(
      'deps/helper3@1.0.0',
      'https://cdn2.test/sub/app@1.0.0%2B1/card/card.component.js',
    );
    expect(requested[2]).toBe('https://cdn2.test/sub/deps/helper3@1.0.0/helper3@1.0.0.json');

    await index.ensureDescriptorBeforeLoad(
      'deps/helper4@1.0.0',
      'https://cdn2.test/my%20site/%40acme/kit@1.0.0/card/card.component.js',
    );
    expect(requested[3]).toBe('https://cdn2.test/my%20site/deps/helper4@1.0.0/helper4@1.0.0.json');

    // Smuggled %2F or %5C in segment must NOT match as module root; falls back to primary base
    await index.ensureDescriptorBeforeLoad(
      'deps/helper5@1.0.0',
      'https://cdn2.test/sub/%40acme%2Fkit@1.0.0/card/card.component.js',
    );
    expect(requested[4]).toBe('https://primary.test/deps/helper5@1.0.0/helper5@1.0.0.json');

    await index.ensureDescriptorBeforeLoad(
      'deps/helper6@1.0.0',
      'https://cdn2.test/sub/deps/pkg@1.0.0/a%5Cb.js',
    );
    expect(requested[5]).toBe('https://primary.test/deps/helper6@1.0.0/helper6@1.0.0.json');
  });

  it('resolves non-platform site palettes directly from their source base without probing projects/platform first', async () => {
    const requested: string[] = [];
    const fetchImpl = ((input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requested.push(url);
      if (url.startsWith('https://code.mosetta.dev/projects/docs/')) {
        return Promise.resolve(new Response(JSON.stringify({ id: '@mosetta/docs@0.0.10/cli/component', assets: [] }), { status: 200 }));
      }
      return Promise.resolve(new Response('Not found', { status: 404 }));
    }) as typeof fetch;

    const index = new TileCatalogIndex({
      base: 'https://code.mosetta.dev/projects/platform/',
      realmCatalog: {},
      sources: {
        platform: 'https://code.mosetta.dev/projects/platform/',
        docs: 'https://code.mosetta.dev/projects/docs/',
      },
      placed: {},
      fetchImpl,
    });

    const entity = await index.entityOf('@mosetta/docs@0.0.10/cli', 'https://code.mosetta.dev/projects/platform/');
    expect(entity?.id).toBe('@mosetta/docs@0.0.10/cli/component');
    expect(requested).toEqual(['https://code.mosetta.dev/projects/docs/@mosetta/docs@0.0.10/cli/cli.component.json']);
  });
});

describe('StylesheetInjector', () => {
  it('injects dependency CSS before module CSS and deduplicates already-declared sheets', async () => {
    const pkgId = 'deps/@acme/ui@1.0.0';
    const tileId = '@acme/app@1.0.0/forms/card/component';
    const index = new TileCatalogIndex({
      base: 'https://host.example/',
      realmCatalog: {
        [tileId]: { id: tileId, assets: ['card.styles.css'], dependencies: [pkgId] },
        [pkgId]: { id: pkgId, assets: ['pkg.css', 'already.css'] },
      },
      sources: {},
      placed: {},
    });

    const appended: Array<{ rel: string; href: string }> = [];
    const existingLinks = [{ href: 'https://host.example/deps/@acme/ui@1.0.0/already.css' }];
    const fakeDocument = {
      querySelectorAll: () => existingLinks,
      createElement: () => {
        const listeners = new Map<string, () => void>();
        return {
          rel: '',
          href: '',
          sheet: null,
          addEventListener(type: string, fn: () => void) {
            listeners.set(type, fn);
          },
          removeEventListener(type: string) {
            listeners.delete(type);
          },
          triggerLoad() {
            listeners.get('load')?.();
          },
        };
      },
      head: {
        appendChild(link: { rel: string; href: string; triggerLoad(): void }) {
          appended.push({ rel: link.rel, href: link.href });
          queueMicrotask(() => link.triggerLoad());
        },
      },
    } as unknown as Document;

    const injector = new StylesheetInjector(index, fakeDocument, 50);
    await injector.ensureCss(tileId, 'https://host.example/');
    await injector.ensureCss(tileId, 'https://host.example/');

    expect(appended).toEqual([
      { rel: 'stylesheet', href: 'https://host.example/deps/@acme/ui@1.0.0/pkg.css' },
      { rel: 'stylesheet', href: 'https://host.example/@acme/app@1.0.0/forms/card/card.styles.css' },
    ]);
  });

  it('keeps discovered secondary-host base in sourceBaseOf and artifactUrl after ensureDescriptorBeforeLoad caches a descriptor without provider', async () => {
    const tileId = '@mosetta/docs@0.0.16/docsShell/component';
    const platformBase = 'https://code.mosetta.dev/projects/platform/';
    const docsBase = 'https://code.mosetta.dev/projects/docs/';
    const fetched: string[] = [];

    const index = new TileCatalogIndex({
      base: platformBase,
      realmCatalog: {},
      sources: { docs: docsBase },
      placed: {},
      fetchImpl: (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        fetched.push(url);
        if (url === `${docsBase}@mosetta/docs@0.0.16/docsShell/docsShell.component.json`) {
          return Promise.resolve(new Response(JSON.stringify({ id: tileId, integrity: 'sha256-abc1234567890abcdef' }), { status: 200 }));
        }
        return Promise.resolve(new Response('Not found', { status: 404 }));
      },
    });

    await index.ensureDescriptorBeforeLoad(tileId, `${platformBase}@mosetta/editor@0.0.105/canvas/canvas.component.js`);

    expect(fetched).toEqual([`${docsBase}@mosetta/docs@0.0.16/docsShell/docsShell.component.json`]);
    expect(index.sourceBaseOf(tileId, platformBase)).toBe(docsBase);
    expect(index.artifactUrl(tileId, 'docsShell.component.js', platformBase))
      .toContain(`${docsBase}@mosetta/docs@0.0.16/docsShell/docsShell.component.js?v=`);
  });

  it('never fetches .json descriptors for CSS dependencies while keeping realm-catalog CSS entries', async () => {
    const tileId = '@mosetta/docs@0.0.20/cardGrid/component';
    const baseCss = 'deps/@mosetta/ui@0.0.48/css/base.css';
    const themeCss = 'deps/@mosetta/ui@0.0.48/css/platform-theme.css';
    const docsBase = 'https://code.mosetta.link/projects/docs/';
    const platformBase = 'https://code.mosetta.link/projects/platform/';
    const fetched: string[] = [];

    const index = new TileCatalogIndex({
      base: platformBase,
      realmCatalog: {
        [baseCss]: { id: baseCss, assets: ['base.css'], integrity: 'sha256-base1234' },
      },
      sources: { docs: docsBase },
      placed: {},
      fetchImpl: (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        fetched.push(url);
        if (url === `${docsBase}@mosetta/docs@0.0.20/cardGrid/cardGrid.component.json`) {
          return Promise.resolve(new Response(JSON.stringify({
            id: tileId,
            dependencies: [baseCss, themeCss],
            assets: ['cardGrid.styles.css'],
          }), { status: 200 }));
        }
        return Promise.resolve(new Response('Not found', { status: 404 }));
      },
    });

    const closure = await index.closureOf(tileId, platformBase);
    await index.ensureDescriptorBeforeLoad(themeCss, `${docsBase}@mosetta/docs@0.0.20/cardGrid/cardGrid.component.js`);

    expect(fetched).toEqual([`${docsBase}@mosetta/docs@0.0.20/cardGrid/cardGrid.component.json`]);
    expect(fetched.some((url) => url.endsWith('.css.json'))).toBe(false);
    expect(closure.get(baseCss)?.entity?.assets).toEqual(['base.css']);
    expect(closure.get(themeCss)?.entity).toEqual({
      id: themeCss,
      assets: ['platform-theme.css'],
      dependencies: [],
    });
  });

  it('loads dynamically discovered secondary-host tile scripts from the discovered host without probing projects/platform', async () => {
    const tileId = '@mosetta/docs@0.0.20/cardGrid/component';
    const platformBase = 'https://code.mosetta.link/projects/platform/';
    const docsBase = 'https://code.mosetta.link/projects/docs/';
    const realmCatalog: Record<string, ITileDescriptor> = {};
    const sources: Record<string, string> = { docs: docsBase };
    const placed: Record<string, string> = {};
    const fetchedDescriptors: string[] = [];
    const loadedScripts: string[] = [];
    const registry: Record<string, [unknown, string[]]> = {};

    const index = new TileCatalogIndex({
      base: platformBase,
      realmCatalog,
      sources,
      placed,
      fetchImpl: (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        fetchedDescriptors.push(url);
        if (url === `${docsBase}@mosetta/docs@0.0.20/cardGrid/cardGrid.component.json`) {
          return Promise.resolve(new Response(JSON.stringify({
            id: tileId,
            integrity: 'sha256-9LjERVP5ui7jNUnsyUCzN29z5LaRAtz4wcKZTrctJco=',
            dependencies: [],
          }), { status: 200 }));
        }
        return Promise.resolve(new Response('Not found', { status: 404 }));
      },
    });

    const baseOf = (id: string): string | undefined => {
      const entry = lookupCatalogEntry(realmCatalog, id);
      if (entry?.provider) return sources[entry.provider];
      const discovered = placed[id] ?? placed[canonicalCatalogId(id)];
      if (discovered) return discovered;
      return entry ? platformBase : undefined;
    };

    const loader = createModuleLoader({
      base: platformBase,
      baseOf,
      integrityOf: (id: string) => lookupCatalogEntry(realmCatalog, id)?.integrity,
      registry,
      beforeLoad: (id: string, parentUrl?: string) => index.ensureDescriptorBeforeLoad(id, parentUrl),
      loadScript: (url: string) => {
        loadedScripts.push(url);
        registry[tileId] = [
          (_req: unknown, exp: Record<string, unknown>) => {
            exp.default = { ok: true };
          },
          [],
        ];
        return Promise.resolve();
      },
    });

    await loader.import(`${docsBase}@mosetta/docs@0.0.20/cardGrid/cardGrid.component.js`);

    expect(fetchedDescriptors).toEqual([`${docsBase}@mosetta/docs@0.0.20/cardGrid/cardGrid.component.json`]);
    expect(loadedScripts).toEqual([
      `${docsBase}@mosetta/docs@0.0.20/cardGrid/cardGrid.component.js?v=9LjERVP5ui7jNUns`,
    ]);
    expect(loadedScripts.some((url) => url.startsWith(platformBase))).toBe(false);
  });

  it('aligns singleton shared dep IDs during closureOf so lazy/inline tiles never 404 stale SDK descriptors', async () => {
    const landingBase = 'https://code.example/projects/landing/';
    const tileId = '@mosetta/landing@0.0.43/cta/component';
    const staleReactDep = 'deps/@mosetta/react@0.0.60-stage.20261213213543';
    const currentReactDep = 'deps/@mosetta/react@0.0.61-stage.20261214172837';
    const realmCatalog: Record<string, ITileDescriptor> = {
      [currentReactDep]: { id: currentReactDep, assets: [], dependencies: [] },
    };
    const fetchedUrls: string[] = [];

    const index = new TileCatalogIndex({
      base: 'https://code.example/projects/platform/',
      realmCatalog,
      sources: { landing: landingBase },
      placed: {},
      versions: {
        shared: {
          '@mosetta/react': { singleton: true, version: '0.0.61-stage.20261214172837' },
        },
      },
      fetchImpl: (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        fetchedUrls.push(url);
        if (url === `${landingBase}@mosetta/landing@0.0.43/cta/cta.component.json`) {
          return Promise.resolve(new Response(JSON.stringify({
            id: tileId,
            assets: ['cta.styles.css'],
            dependencies: [staleReactDep],
          }), { status: 200 }));
        }
        return Promise.resolve(new Response('Not found', { status: 404 }));
      },
    });

    const closure = await index.closureOf(tileId, landingBase);
    expect([...closure.keys()]).toEqual([tileId, currentReactDep]);
    expect(fetchedUrls).toEqual([`${landingBase}@mosetta/landing@0.0.43/cta/cta.component.json`]);
  });
});
