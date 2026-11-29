import { describe, expect, it } from 'vitest';
import { addSources, collectTreeRefs, TileCatalogIndex, withSlash } from '../src/bootstrapCatalog';
import type { ITileDescriptor } from '../src/bootstrapCatalog';
import { StylesheetInjector } from '../src/bootstrapStyles';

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
});

describe('TileCatalogIndex', () => {
  it('resolves catalog entries, provider bases, integrity-versioned URLs, and on-demand descriptor discovery', async () => {
    const realmCatalog: Record<string, ITileDescriptor> = {
      modA: { id: 'modA', provider: 'kit', integrity: 'sha256-AA==', dependencies: ['depOutside'] },
    };
    const sources: Record<string, string> = { kit: 'https://kit.example/' };
    const placed: Record<string, string> = {};
    const fetchedUrls: string[] = [];

    const fetchImpl = ((input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      fetchedUrls.push(url);
      if (url === 'https://host.example/modules/depOutside/depOutside.json') {
        return Promise.resolve(new Response(JSON.stringify({ id: 'depOutside', assets: ['dep.css'] }), { status: 200 }));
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

    expect(index.sourceBaseOf('modA', 'https://host.example/')).toBe('https://kit.example/');
    expect(index.artifactUrl('modA', 'modA.js', 'https://host.example/'))
      .toBe('https://kit.example/modules/modA/modA.js?v=AA');

    const closure = await index.closureOf('modA', 'https://host.example/');
    expect([...closure.keys()]).toEqual(['modA', 'depOutside']);
    expect(placed.depOutside).toBe('https://host.example/');
    expect(fetchedUrls).toContain('https://host.example/modules/depOutside/depOutside.json');

    index.mergePage({
      providers: { extra: 'https://extra.example' },
      catalog: { modB: { id: 'modB', provider: 'extra' } },
    });
    expect(index.sourceBaseOf('modB', 'https://host.example/')).toBe('https://extra.example/');
  });
});

describe('StylesheetInjector', () => {
  it('injects dependency CSS before module CSS and deduplicates already-declared sheets', async () => {
    const pkgId = '_ns_package_t_package_n_ui_v_1';
    const tileId = '_ns_app_t_component_n_card_v_1';
    const index = new TileCatalogIndex({
      base: 'https://host.example/',
      realmCatalog: {
        [tileId]: { id: tileId, assets: ['card.css'], dependencies: [pkgId] },
        [pkgId]: { id: pkgId, assets: ['pkg.css', 'already.css'] },
      },
      sources: {},
      placed: {},
    });

    const appended: Array<{ rel: string; href: string }> = [];
    const existingLinks = [{ href: `https://host.example/modules/${pkgId}/already.css` }];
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
      { rel: 'stylesheet', href: `https://host.example/modules/${pkgId}/pkg.css` },
      { rel: 'stylesheet', href: `https://host.example/modules/${tileId}/card.css` },
    ]);
  });
});
