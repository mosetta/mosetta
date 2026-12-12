import * as React from 'react';
import { createElement } from 'react';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '@mosetta/core';
import type { IBlueprint, IBlueprintNode } from '@mosetta/core';
import { FACTORY_REGISTRY_GLOBAL } from '@mosetta/runtime/loader';
import type { TFactoryRegistry, TModuleFactory } from '@mosetta/runtime/loader';
import { depCdnPath, formatDepId } from '@mosetta/core/naming';
import { HEAD_KEY_ATTRIBUTE } from '@mosetta/runtime/client';
import { Mosaic, MosaicProvider, useMosaic } from '../src/mosaic';
import { MosaicTilesHolder } from '../src/mosaicHolder';
import type { IMosaicTilesHolder } from '../src/mosaicHolder';

const BANNER_REF = '@core/ui@1.0.0/banner/component';
const CARD_REF = 'acme@1.0.0/card/component';
const UNVOUCHED_REF = 'acme@1.0.0/unvouched/component';
const STOLEN_REF = '@core/ui@1.0.0/hijack/component';
const FALLBACK_ONLY_REF = 'fallback@1.0.0/widget/component';
const STYLED_REF = 'acme@1.0.0/styled/component';

const REACT_DEP = formatDepId('react', '19.2.0');
const JSX_RUNTIME_DEP = formatDepId('react/jsx-runtime', '19.2.0');
const JSX_DEV_RUNTIME_DEP = formatDepId('react/jsx-dev-runtime', '19.2.0');
const MOSETTA_REACT_DEP = formatDepId('@mosetta/react', '0.0.43');
const CUSTOM_SDK_DEP = formatDepId('acme-sdk', '1.0.0');

interface IRegistryGlobal {
  [FACTORY_REGISTRY_GLOBAL]?: TFactoryRegistry;
  __mosettaModules__?: unknown;
  document?: unknown;
}

const registeredIds: string[] = [];

function registerPassiveFactory(id: string, deps: readonly string[], factory: TModuleFactory): void {
  const g = globalThis as unknown as IRegistryGlobal;
  if (!g[FACTORY_REGISTRY_GLOBAL]) g[FACTORY_REGISTRY_GLOBAL] = {};
  g[FACTORY_REGISTRY_GLOBAL][id] = [factory, deps];
  registeredIds.push(id);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createFetchMock(routes: Readonly<Record<string, () => Response | Promise<Response>>>): typeof fetch {
  return vi.fn<typeof fetch>((input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const handler = routes[url];
    if (!handler) return Promise.resolve(new Response('Not Found', { status: 404 }));
    return Promise.resolve(handler());
  });
}

function renderWithPreparedHolder(holder: IMosaicTilesHolder, element: ReactElement): string {
  const origGet = MosaicTilesHolder.prototype.getModule.bind(holder);
  const origIsPrepared = MosaicTilesHolder.prototype.isPrepared.bind(holder);
  const origPrepare = MosaicTilesHolder.prototype.prepare.bind(holder);
  const spyGet = vi.spyOn(MosaicTilesHolder.prototype, 'getModule').mockImplementation(origGet);
  const spyIsPrepared = vi.spyOn(MosaicTilesHolder.prototype, 'isPrepared').mockImplementation(origIsPrepared);
  const spyPrepare = vi.spyOn(MosaicTilesHolder.prototype, 'prepare').mockImplementation(origPrepare);
  try {
    return renderToStaticMarkup(createElement(MosaicProvider, { tileHosts: [] }, element));
  } finally {
    spyGet.mockRestore();
    spyIsPrepared.mockRestore();
    spyPrepare.mockRestore();
  }
}

interface IMockStyleElement {
  readonly tagName: string;
  readonly attrs: Record<string, string>;
  textContent: string;
  parentNode: object | null;
  setAttribute(name: string, value: string): void;
  remove(): void;
  replaceWith(next: IMockStyleElement): void;
}

function createMockHeadDocument(): { readonly doc: Document; readonly headChildren: IMockStyleElement[] } {
  const headChildren: IMockStyleElement[] = [];
  const head = {
    appendChild(el: IMockStyleElement): IMockStyleElement {
      el.parentNode = head;
      headChildren.push(el);
      return el;
    },
  };
  const doc = {
    head,
    createElement(tag: string): IMockStyleElement {
      const el: IMockStyleElement = {
        tagName: tag.toLowerCase(),
        attrs: {},
        textContent: '',
        parentNode: null,
        setAttribute(name: string, value: string): void {
          el.attrs[name] = value;
        },
        remove(): void {
          const idx = headChildren.indexOf(el);
          if (idx >= 0) headChildren.splice(idx, 1);
          el.parentNode = null;
        },
        replaceWith(next: IMockStyleElement): void {
          const idx = headChildren.indexOf(el);
          next.parentNode = head;
          if (idx >= 0) headChildren[idx] = next;
          else headChildren.push(next);
          el.parentNode = null;
        },
      };
      return el;
    },
  } as unknown as Document;
  return { doc, headChildren };
}

afterEach(() => {
  const g = globalThis as unknown as IRegistryGlobal;
  const reg = g[FACTORY_REGISTRY_GLOBAL];
  if (reg) {
    for (const id of registeredIds) delete reg[id];
  }
  registeredIds.length = 0;
  delete g.document;
  vi.restoreAllMocks();
});

describe('@mosetta/react/mosaic', () => {
  it('fetches and merges modules.json from multiple tile hosts and substitutes host React & @mosetta/react', async () => {
    const seenDeps: { react?: unknown; jsx?: unknown; jsxDev?: unknown; mosettaReact?: unknown; sdk?: unknown } = {};
    const customSdk = { tag: 'host-sdk-instance' };

    registerPassiveFactory(
      BANNER_REF,
      [REACT_DEP, JSX_RUNTIME_DEP, JSX_DEV_RUNTIME_DEP, MOSETTA_REACT_DEP, CUSTOM_SDK_DEP],
      (req, exports) => {
        const hostReact = req(REACT_DEP) as typeof React;
        const hostJsx = req(JSX_RUNTIME_DEP);
        const hostJsxDev = req(JSX_DEV_RUNTIME_DEP);
        const hostMosettaReact = req(MOSETTA_REACT_DEP) as typeof import('../src/react');
        const sdk = req(CUSTOM_SDK_DEP) as typeof customSdk;
        seenDeps.react = hostReact;
        seenDeps.jsx = hostJsx;
        seenDeps.jsxDev = hostJsxDev;
        seenDeps.mosettaReact = hostMosettaReact;
        seenDeps.sdk = sdk;

        const Banner: React.FC = () => {
          const settings = hostMosettaReact.useSettings<{ headline: string }>();
          return hostReact.createElement('header', { 'data-sdk': sdk.tag }, settings.headline);
        };
        exports.__esModule = true;
        exports.default = { Component: Banner };
      },
    );

    registerPassiveFactory(CARD_REF, [REACT_DEP, MOSETTA_REACT_DEP], (req, exports) => {
      const hostReact = req(REACT_DEP) as typeof React;
      const hostMosettaReact = req(MOSETTA_REACT_DEP) as typeof import('../src/react');
      const Card: React.FC = () => {
        const settings = hostMosettaReact.useSettings<{ label: string }>();
        return hostReact.createElement('section', null, settings.label);
      };
      exports.__esModule = true;
      exports.default = { Component: Card };
    });

    const requestedUrls: string[] = [];
    const fetchMock = createFetchMock({
      'https://primary.test/tiles/index.json': () => {
        requestedUrls.push('https://primary.test/tiles/index.json');
        return jsonResponse({ version: 1, palettes: { '@core/ui': { latest: '1.0.0', versions: ['1.0.0'] } } });
      },
      'https://primary.test/tiles/@core/ui@1.0.0/manifest.json': () => {
        requestedUrls.push('https://primary.test/tiles/@core/ui@1.0.0/manifest.json');
        return jsonResponse({
          version: 1, pkg: '@core/ui', release: '1.0.0',
          entities: [{ id: BANNER_REF, dependencies: [REACT_DEP, MOSETTA_REACT_DEP] }],
        });
      },
      'https://secondary.test/palettes/index.json': () => {
        requestedUrls.push('https://secondary.test/palettes/index.json');
        return jsonResponse({
          version: 1,
          palettes: {
            acme: { latest: '1.0.0', versions: ['1.0.0'] },
            '@core/ui': { latest: '1.0.0', versions: ['1.0.0'] },
          },
        });
      },
      'https://secondary.test/palettes/acme@1.0.0/manifest.json': () => {
        requestedUrls.push('https://secondary.test/palettes/acme@1.0.0/manifest.json');
        return jsonResponse({
          version: 1, pkg: 'acme', release: '1.0.0',
          entities: [
            { id: CARD_REF, integrity: 'sha256-abcdef0123456789', dependencies: [REACT_DEP, MOSETTA_REACT_DEP] },
            { id: UNVOUCHED_REF, dependencies: [] },
          ],
        });
      },
      'https://secondary.test/palettes/@core/ui@1.0.0/manifest.json': () => {
        requestedUrls.push('https://secondary.test/palettes/@core/ui@1.0.0/manifest.json');
        return jsonResponse({
          version: 1, pkg: '@core/ui', release: '1.0.0',
          entities: [{ id: STOLEN_REF, integrity: 'sha256-9999999999999999', dependencies: [] }],
        });
      },
    });

    const holder = new MosaicTilesHolder({
      tileHosts: ['https://primary.test/tiles', { url: 'https://secondary.test/palettes/', key: 'acme' }],
      versions: { shared: { lodash: { singleton: true, version: '4.17.21' } } },
      substitutions: { 'acme-sdk': customSdk },
      fetch: fetchMock,
    });

    const page: IBlueprint = {
      id: 'home',
      reference: 'app@1.0.0/root/component',
      pattern: '/home',
      children: [
        { id: 'n-banner', reference: BANNER_REF, settings: { headline: 'Welcome SPA' }, children: [] },
        { id: 'n-card', reference: CARD_REF, settings: { label: 'Secondary Host Tile' }, children: [] },
      ],
    };

    expect(holder.isPrepared({ reference: '', children: page.children })).toBe(false);
    await holder.prepare({ reference: '', children: page.children });
    expect(holder.isPrepared({ reference: '', children: page.children })).toBe(true);

    expect(requestedUrls).toEqual([
      'https://primary.test/tiles/index.json',
      'https://secondary.test/palettes/index.json',
      'https://primary.test/tiles/@core/ui@1.0.0/manifest.json',
      'https://secondary.test/palettes/acme@1.0.0/manifest.json',
      'https://secondary.test/palettes/@core/ui@1.0.0/manifest.json',
    ]);
    expect(holder.warnings.some((w) => w.includes(UNVOUCHED_REF))).toBe(true);
    expect(holder.warnings.some((w) => w.includes('@core/ui belongs to host-0'))).toBe(true);

    expect(holder.moduleLoader.resolve(BANNER_REF)).toBe(
      'https://primary.test/tiles/@core/ui@1.0.0/banner/banner.component.js',
    );
    expect(holder.moduleLoader.resolve(CARD_REF)).toBe(
      'https://secondary.test/palettes/acme@1.0.0/card/card.component.js?v=abcdef0123456789',
    );
    expect(holder.moduleLoader.resolve(formatDepId('lodash', '4.17.20'))).toBe(
      `https://primary.test/tiles/${depCdnPath(formatDepId('lodash', '4.17.21'))}`,
    );

    expect(seenDeps.react).toBe(React);
    expect(seenDeps.sdk).toBe(customSdk);
    expect(seenDeps.mosettaReact).toBeDefined();
    expect(seenDeps.jsx).toBeDefined();
    expect(seenDeps.jsxDev).toBeDefined();
  });

  it('renders both full IBlueprint and bare IBlueprintNode through MosaicProvider + Mosaic without global holder', async () => {
    const MOSETTA_REACT_INTERNAL_DEP = formatDepId('@mosetta/react/internal', '0.0.1');
    registerPassiveFactory(BANNER_REF, [REACT_DEP, MOSETTA_REACT_DEP, MOSETTA_REACT_INTERNAL_DEP], (req, exports) => {
      const hostReact = req(REACT_DEP) as typeof React;
      const hostMosettaReact = req(MOSETTA_REACT_DEP) as typeof import('../src/react');
      const hostMosettaReactInternal = req(MOSETTA_REACT_INTERNAL_DEP) as typeof import('../src/internal');
      const Banner: React.FC = () => {
        const settings = hostMosettaReact.useSettings<{ text: string }>();
        const page = hostMosettaReactInternal.usePage();
        return hostReact.createElement('h1', { 'data-pattern': page.pattern }, settings.text);
      };
      exports.__esModule = true;
      exports.default = { Component: Banner };
    });

    const fetchMock = createFetchMock({
      'https://cdn.test/modules.json': () => jsonResponse([{ id: BANNER_REF, dependencies: [] }]),
    });

    const blueprint: IBlueprint = {
      id: 'page-1',
      reference: 'unused@1.0.0/root/component',
      pattern: '/products',
      children: [
        { id: 'hero-1', reference: BANNER_REF, settings: { text: 'Catalog Page' }, children: [] },
      ],
    };

    const bareNode: IBlueprintNode = {
      id: 'standalone-1',
      reference: BANNER_REF,
      settings: { text: 'Bare Node' },
      children: [],
    };

    expect((globalThis as unknown as IRegistryGlobal).__mosettaModules__).toBeUndefined();

    const beforeHtml = renderToStaticMarkup(
      createElement(
        MosaicProvider,
        { tileHosts: ['https://cdn.test'], fetch: fetchMock, fallback: createElement('span', null, 'provider-loading') },
        createElement(Mosaic, { blueprint }),
        createElement(Mosaic, { blueprint: bareNode, fallback: createElement('span', null, 'local-loading') }),
        createElement(Mosaic, { blueprint: bareNode, fallback: null }),
      ),
    );
    expect(beforeHtml).toContain('provider-loading');
    expect(beforeHtml).toContain('local-loading');

    let capturedHolder: IMosaicTilesHolder | null = null;
    function CaptureHolder(): null {
      capturedHolder = useMosaic().holder;
      return null;
    }

    renderToStaticMarkup(
      createElement(MosaicProvider, { tileHosts: ['https://cdn.test'], fetch: fetchMock }, createElement(CaptureHolder)),
    );
    expect(capturedHolder).not.toBeNull();
    await capturedHolder!.prepare({ reference: '', children: blueprint.children });

    const preparedBlueprintHtml = renderWithPreparedHolder(
      capturedHolder!,
      createElement(Mosaic, { blueprint }),
    );
    expect(preparedBlueprintHtml).toContain('data-mosetta-node="hero-1"');
    expect(preparedBlueprintHtml).toContain('data-pattern="/products"');
    expect(preparedBlueprintHtml).toContain('Catalog Page');

    const preparedNodeHtml = renderWithPreparedHolder(
      capturedHolder!,
      createElement(Mosaic, { blueprint: bareNode }),
    );
    expect(preparedNodeHtml).toContain('data-mosetta-node="standalone-1"');
    expect(preparedNodeHtml).toContain('data-pattern="/"');
    expect(preparedNodeHtml).toContain('Bare Node');
    expect((globalThis as unknown as IRegistryGlobal).__mosettaModules__).toBeUndefined();
  });

  it('degrades gracefully when modules.json returns 404 by falling back to per-tile descriptor discovery', async () => {
    registerPassiveFactory(FALLBACK_ONLY_REF, [REACT_DEP, MOSETTA_REACT_DEP], (req, exports) => {
      const hostReact = req(REACT_DEP) as typeof React;
      const hostMosettaReact = req(MOSETTA_REACT_DEP) as typeof import('../src/react');
      const Widget: React.FC = () => {
        const settings = hostMosettaReact.useSettings<{ label: string }>();
        return hostReact.createElement('div', { 'data-widget': 'ok' }, settings.label);
      };
      exports.__esModule = true;
      exports.default = { Component: Widget };
    });

    const tileJsonUrl = 'https://secondary.test/fallback@1.0.0/widget/widget.component.json';
    const fetchMock = createFetchMock({
      'https://primary.test/modules.json': () => new Response('Not Found', { status: 404 }),
      'https://secondary.test/modules.json': () => Promise.reject(new Error('network down')),
      [tileJsonUrl]: () => jsonResponse({
        id: FALLBACK_ONLY_REF,
        integrity: 'sha256-fallback12345678',
        dependencies: [],
      }),
    });

    const holder = new MosaicTilesHolder({
      tileHosts: ['https://primary.test', { url: 'https://secondary.test', key: 'secondary' }],
      fetch: fetchMock,
    });

    const node: IBlueprintNode = {
      id: 'w-1',
      reference: FALLBACK_ONLY_REF,
      settings: { label: 'Loaded After 404' },
      children: [],
    };

    await holder.prepare(node);
    const loaded = holder.getModule(FALLBACK_ONLY_REF);
    expect(loaded?.error).toBeUndefined();
    expect(loaded?.module?.Component).toBeTypeOf('function');
    expect(holder.moduleLoader.resolve(FALLBACK_ONLY_REF)).toBe(
      'https://secondary.test/fallback@1.0.0/widget/widget.component.js?v=fallback12345678',
    );

    const html = renderWithPreparedHolder(holder, createElement(Mosaic, { blueprint: node }));
    expect(html).toContain('data-widget="ok"');
    expect(html).toContain('Loaded After 404');
  });

  it('uses a style-only HEAD_WRITER_TOKEN that allows useStyler() and ignores host <title>/<meta>', async () => {
    registerPassiveFactory(STYLED_REF, [REACT_DEP, MOSETTA_REACT_DEP], (req, exports) => {
      const hostReact = req(REACT_DEP) as typeof React;
      const hostMosettaReact = req(MOSETTA_REACT_DEP) as typeof import('../src/react');
      const StyledBox: React.FC = () => {
        const styler = hostMosettaReact.useStyler();
        const addToHead = hostMosettaReact.useAddToHead();
        addToHead('host-title', 'title', {}, 'Hijacked Title');
        addToHead('host-meta', 'meta', { name: 'description', content: 'Hijacked Meta' });
        return hostReact.createElement('div', { ...styler.part('root') }, 'Styled');
      };
      exports.__esModule = true;
      exports.default = { Component: StyledBox };
    });

    const fetchMock = createFetchMock({
      'https://cdn.test/modules.json': () => jsonResponse([{ id: STYLED_REF, dependencies: [] }]),
    });
    const holder = new MosaicTilesHolder({ tileHosts: ['https://cdn.test'], fetch: fetchMock });
    const node: IBlueprintNode = {
      id: 'styled-1',
      reference: STYLED_REF,
      settings: { styles: { root: { base: { color: '#ff0000' } } } },
      children: [],
    };
    await holder.prepare(node);

    // Safe no-op during SSR (document is undefined).
    const ssrHtml = renderWithPreparedHolder(holder, createElement(Mosaic, { blueprint: node }));
    expect(ssrHtml).toContain('Styled');

    // In DOM: writes <style> for useStyler(), ignores <title> and <meta>.
    const { doc, headChildren } = createMockHeadDocument();
    (globalThis as unknown as IRegistryGlobal).document = doc;
    renderWithPreparedHolder(holder, createElement(Mosaic, { blueprint: node }));

    expect(headChildren).toHaveLength(1);
    expect(headChildren[0].tagName).toBe('style');
    expect(headChildren[0].attrs[HEAD_KEY_ATTRIBUTE]).toBe('styler:styled-1');
    expect(headChildren[0].attrs['data-mosetta-styler']).toBe('styled-1');
    expect(headChildren[0].textContent).toContain('#ff0000');
  });

  it('throws ReactBindingError when useMosaic() is called outside MosaicProvider', () => {
    function Outside(): null {
      useMosaic();
      return null;
    }

    let caught: unknown;
    try {
      renderToStaticMarkup(createElement(Outside));
    } catch (err) {
      caught = err;
    }
    expect(AppError.isAppError(caught, 'REACT_CONTEXT_MISSING')).toBe(true);
  });
});
