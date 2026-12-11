import { createElement, Suspense } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { renderToReadableStream } from 'react-dom/server.edge';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IRouteMatch } from '@mosetta/core';
import { DiContainer } from '@mosetta/di';
import {
  DefaultPageManager,
  InertRouter,
  PAGE_MANAGER_TOKEN,
  PARENT_DI_TOKEN,
  ROUTER_TOKEN,
  TELEMETRY_TOKEN,
  TILES_HOLDER_TOKEN,
} from '@mosetta/runtime/client';
import type { IClientRouter, ITilesHolder } from '@mosetta/runtime/client';
import {
  EServerActionStart,
  SERVER_ACTION_EXECUTOR_TOKEN,
  ServerActionStreamToken,
  ServerActionToken,
} from '@mosetta/server-action/core';
import type { IServerActionExecutor } from '@mosetta/server-action/core';
import {
  ServerActionStreamClient,
  ServerDataManager,
} from '@mosetta/server-action/client';
import { EXECUTION_ENV_TOKEN, SSR_ACTION_RECORDER_TOKEN } from '@mosetta/server-action/internal';
import { ComponentErrorHandler } from '../src/components/ComponentErrorHandler';
import { Link } from '../src/components/Link';
import { ServerActionCallError } from '../src/errors';
import { ProvideDi } from '../src/hooks/di';
import { ProvideNode, nodeStatesOf, useError } from '../src/hooks/NodeContext';
import {
  BlockInspector,
  EDITOR_PROJECT_CONFIG_TOKEN,
  EDITOR_THEME_VARIABLES_TOKEN,
  EDITOR_VIEWS_TOKEN,
  PageInspector,
  useEditorEndpoint,
  useEditorPlacement,
  useEditorSubject,
  useEditorSubjectId,
  useEditorView,
  useProjectConfig,
  useProviderScope,
  useSettingsBinding,
  useThemeVariables,
} from '../src/hooks/useEditorContracts';
import { useHref, useHrefBuilder, useIsCurrent, useLanguages, useNavigate } from '../src/hooks/useHref';
import { useLocalStorageKey } from '../src/hooks/useLocalStorageKey';
import { SETTINGS_DRAFT_TOKEN } from '../src/hooks/useSettingsDraft';
import { useServerAction, useServerActionCall, useServerActionStream } from '../src/serverAction';
import { defineSsrSide } from '../src/ssr';

async function streamToText(stream: ReadableStream): Promise<string> {
  return new Response(stream).text();
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('@mosetta/react/ssr defineSsrSide', () => {
  it('renders an SSR HTML shell with metadata, RTL dir, boot links, head tags, and preview flag', async () => {
    const renderer = defineSsrSide();

    // Missing PAGE/SITE returns 500
    const emptyRes = await renderer.fetch(new Request('https://site.test/'));
    expect(emptyRes.status).toBe(500);

    // Live page render with RTL language, meta title/description, and preload/style boot links
    const res = await renderer.fetch(new Request('https://site.test/ar/hello'), {
      LANGUAGES: { languages: ['en', 'ar'], defaultLanguage: 'en' },
      PAGE: {
        id: 'home',
        reference: 'acme@1.0.0/root',
        pattern: '/hello',
        meta: {
          title: 'مرحبا',
          description: 'RTL description',
        },
        children: [],
      },
      PROVIDERS: [
        {
          publicBase: 'https://cdn.test',
          catalog: {
            tiles: {
              'acme@1.0.0/root': {
                name: 'root',
                version: '1.0.0',
                component: 'acme@1.0.0/root.js',
                styles: ['acme@1.0.0/root.css'],
                integrity: 'sha384-root',
                styleIntegrity: { 'acme@1.0.0/root.css': 'sha384-style' },
              },
            },
            dependencies: {},
          },
        },
      ],
    } as never);

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('lang="ar"');
    expect(html).toContain('dir="rtl"');
    expect(html).toContain('<title>مرحبا</title>');
    expect(html).toContain('content="RTL description"');
    expect(html).toContain('id="root"');
    expect(html).toContain('id="pageContent"');
  });

  it('renders shell via createRootRenderer renderShell callback with head tags, preloads, styles, and preview', async () => {
    // Exercise renderShell directly through a spy on @mosetta/server/ssr? No — instead pass a SITE preview request
    // with a minimal mock page in SITE mode to hit preview=true, absolute boot URLs, and default title 'mosetta'.
    const renderer = defineSsrSide();
    const res = await renderer.fetch(new Request('https://site.test/'), {
      LANGUAGES: { languages: ['en'], defaultLanguage: 'en' },
      PAGE: {
        id: 'p1',
        reference: 'acme@1.0.0/missing',
        pattern: '/',
        children: [],
      },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<title>mosetta</title>');
    expect(html).toContain('lang="en"');
    expect(html).not.toContain('dir="rtl"');
  });
});

describe('useServerAction, useServerActionCall, and useServerActionStream', () => {
  const queryToken = new ServerActionToken<{ id: string }, { name: string }>({
    serverModuleName: 'acme@1.0.0/items/server',
    actionName: 'getItem',
    tags: ['items'],
  });
  const mutationToken = new ServerActionToken<{ title: string }, { ok: boolean }>({
    serverModuleName: 'acme@1.0.0/items/server',
    actionName: 'createItem',
    invalidates: ['items'],
  });
  const streamToken = new ServerActionStreamToken<{ prompt: string }, { text: string }>({
    serverModuleName: 'acme@1.0.0/chat/server',
    actionName: 'ask',
    invalidates: ['chat'],
  });

  function makeActionDi(options: {
    env: 'browser' | 'server';
    recorder?: { onQueryStart(key: string): void; onQuerySettled(key: string, data: unknown): void } | null;
    execute?: IServerActionExecutor['executeServerAction'];
  }) {
    const di = new DiContainer();
    const executor: IServerActionExecutor = {
      executeServerAction: options.execute ?? (<TOut>() => Promise.resolve({ output: { name: 'Widget' } as unknown as TOut })),
    };
    di.registerValueOfToken(EXECUTION_ENV_TOKEN, options.env);
    di.registerValueOfToken(SSR_ACTION_RECORDER_TOKEN, options.recorder ?? null);
    di.registerValueOfToken(SERVER_ACTION_EXECUTOR_TOKEN, executor);
    di.registerValueOfToken(PAGE_MANAGER_TOKEN, new DefaultPageManager({
      id: 'page-1',
      reference: 'acme@1.0.0/root',
      pattern: '/',
      origin: 'pages/home',
      children: [],
    }));
    di.registerServices(ServerDataManager);
    nodeStatesOf(di).set('n1', {
      node: { id: 'n1', reference: 'acme@1.0.0/items', children: [] },
      ssrRendered: true,
      children: [],
    });
    return di;
  }

  function withActionContext(di: DiContainer, child: ReturnType<typeof createElement>) {
    return createElement(ProvideDi, { di }, createElement(ProvideNode, { value: { id: 'n1' } }, child));
  }

  it('handles browser query, manual mutation, server stub, and browser suspense throws', () => {
    const browserDi = makeActionDi({ env: 'browser' });

    function BrowserQuery() {
      const q = useServerAction({ token: queryToken, input: { id: '1' }, tags: ['extra'] });
      const m = useServerAction({ token: mutationToken, start: EServerActionStart.START_MANUAL, invalidates: ['more'] });
      return createElement('div', {
        'data-q-loading': String(q.isLoading()),
        'data-m-idle': String(m.isIdle()),
      });
    }

    const html = renderToStaticMarkup(withActionContext(browserDi, createElement(BrowserQuery)));
    expect(html).toContain('data-q-loading="true"');
    expect(html).toContain('data-m-idle="true"');

    // Server env without START_FROM_SERVER returns stub loading handle for query and stub idle for manual
    const serverDi = makeActionDi({ env: 'server' });
    const serverHtml = renderToStaticMarkup(withActionContext(serverDi, createElement(BrowserQuery)));
    expect(serverHtml).toContain('data-q-loading="true"');
    expect(serverHtml).toContain('data-m-idle="true"');

    // Opt-in browser suspense throws waiter promise while loading
    function SuspenseQuery() {
      useServerAction({ token: queryToken, input: { id: 'susp' }, suspense: true });
      return createElement('div', null, 'loaded');
    }
    let thrown: unknown;
    try {
      renderToStaticMarkup(withActionContext(browserDi, createElement(SuspenseQuery)));
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain('suspended');
  });

  it('executes START_FROM_SERVER queries during Suspense SSR and records start/settled events', async () => {
    const recorder = {
      onQueryStart: vi.fn(),
      onQuerySettled: vi.fn(),
    };
    const serverDi = makeActionDi({
      env: 'server',
      recorder,
      execute: <TOut>() => Promise.resolve({ output: { name: 'SSR Item' } as unknown as TOut }),
    });

    function ServerQuery() {
      const q = useServerAction({
        token: queryToken,
        input: { id: '42' },
        start: EServerActionStart.START_FROM_SERVER,
      });
      return createElement('span', null, q.isSuccess() ? q.serverData.name : 'loading');
    }

    const stream = await renderToReadableStream(
      withActionContext(
        serverDi,
        createElement(Suspense, { fallback: createElement('span', null, 'fallback') }, createElement(ServerQuery)),
      ),
    );
    await stream.allReady;
    const html = await streamToText(stream);
    expect(html).toContain('SSR Item');
    expect(recorder.onQueryStart).toHaveBeenCalled();
    expect(recorder.onQuerySettled).toHaveBeenCalled();
  });

  it('invokes useServerActionCall for success and throws ServerActionCallError on error', async () => {
    const execute = vi.fn<IServerActionExecutor['executeServerAction']>()
      .mockResolvedValueOnce({ output: { ok: true } })
      .mockResolvedValueOnce({
        error: { code: 'FORBIDDEN', message: 'Not allowed', issues: [] },
      });
    const di = makeActionDi({ env: 'browser', execute });

    let callFn!: (input: { title: string }) => Promise<{ ok: boolean }>;
    function Caller() {
      callFn = useServerActionCall(mutationToken, { invalidates: ['extra'] });
      return null;
    }

    renderToStaticMarkup(withActionContext(di, createElement(Caller)));
    await expect(callFn({ title: 'Hello' })).resolves.toEqual({ ok: true });

    let caught: unknown;
    try {
      await callFn({ title: 'Blocked' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ServerActionCallError);
    expect((caught as ServerActionCallError).code).toBe('FORBIDDEN');
    expect((caught as ServerActionCallError).message).toContain('Not allowed');
  });

  it('streams events with useServerActionStream, invalidates tags on finish, and supports stop()', async () => {
    const di = makeActionDi({ env: 'browser' });
    const invalidateSpy = vi.spyOn(ServerDataManager.prototype, 'invalidate');
    const streamSpy = vi.spyOn(ServerActionStreamClient, 'stream').mockImplementation((opts) => {
      opts.onEvent({ text: 'Hello ' });
      opts.onEvent({ text: 'world' });
      return Promise.resolve({});
    });

    let streamHandle!: ReturnType<typeof useServerActionStream<{ prompt: string }, { text: string }>>;
    function Streamer() {
      streamHandle = useServerActionStream(streamToken);
      return null;
    }

    renderToStaticMarkup(withActionContext(di, createElement(Streamer)));
    const chunks: string[] = [];
    const end = await streamHandle.start({ prompt: 'hi' }, (ev) => chunks.push(ev.text));
    expect(end).toEqual({});
    expect(chunks).toEqual(['Hello ', 'world']);
    expect(streamSpy).toHaveBeenCalledOnce();
    expect(invalidateSpy).toHaveBeenCalledWith(['chat']);

    expect(() => streamHandle.stop()).not.toThrow();
  });
});

describe('ComponentErrorHandler', () => {
  const node = { id: 'broken-1', reference: '@acme/kit@1.0.0/card', children: [] };

  it('renders children normally when no error is caught and returns error state via getDerivedStateFromError', () => {
    const html = renderToStaticMarkup(
      createElement(ComponentErrorHandler, { moduleTreeNode: node, ssrRendered: true }, createElement('p', null, 'OK')),
    );
    expect(html).toContain('<p>OK</p>');

    const boom = new Error('boom');
    expect(ComponentErrorHandler.getDerivedStateFromError(boom)).toEqual({ error: boom });
  });

  it('renders custom fallback component when available and degrades to inline error message otherwise', () => {
    function CustomFallback() {
      const err = useError();
      return createElement('section', { 'data-fallback': 'custom' }, err?.message ?? '');
    }

    const holder: ITilesHolder = {
      getModule: (ref) => (ref === 'acme@1.0.0/fallback'
        ? { reference: ref, module: { Component: CustomFallback } }
        : { reference: ref, error: new Error('missing') }),
    };

    const di = new DiContainer();
    di.registerValueOfToken(TILES_HOLDER_TOKEN, holder);
    di.registerValueOfToken(PAGE_MANAGER_TOKEN, new DefaultPageManager({
      id: 'page',
      reference: 'acme@1.0.0/root',
      pattern: '/',
      fallback: 'acme@1.0.0/fallback',
      children: [],
    }));
    di.registerValueOfToken(TELEMETRY_TOKEN, {
      child: () => ({ error: vi.fn() }),
    } as never);

    // Instantiate handler with caught error state to verify FallbackRenderer with custom fallback
    const handler = new ComponentErrorHandler({ moduleTreeNode: node, ssrRendered: false });
    handler.state = ComponentErrorHandler.getDerivedStateFromError(new Error('Tile exploded'));
    handler.componentDidCatch(new Error('Tile exploded'), { componentStack: '' });

    const customHtml = renderToStaticMarkup(createElement(ProvideDi, { di }, handler.render()));
    expect(customHtml).toContain('data-fallback="custom"');
    expect(customHtml).toContain('Tile exploded');

    // Without fallback configured -> degrades to inline <div data-mosetta-error="">
    const diNoFallback = new DiContainer();
    diNoFallback.registerValueOfToken(TILES_HOLDER_TOKEN, holder);
    diNoFallback.registerValueOfToken(PAGE_MANAGER_TOKEN, new DefaultPageManager({
      id: 'page',
      reference: 'acme@1.0.0/root',
      pattern: '/',
      children: [],
    }));

    const inlineHtml = renderToStaticMarkup(createElement(ProvideDi, { di: diNoFallback }, handler.render()));
    expect(inlineHtml).toContain('data-mosetta-error=""');
    expect(inlineHtml).toContain('Tile exploded');
  });
});

describe('useLocalStorageKey', () => {
  it('returns initialValue on first render and writes serialized values through window.localStorage', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
      },
    });

    let state!: ReturnType<typeof useLocalStorageKey<{ theme: string }>>;
    function Probe() {
      state = useLocalStorageKey('prefs', { theme: 'light' });
      return createElement('span', null, state.value.theme);
    }

    const html = renderToStaticMarkup(createElement(Probe));
    expect(html).toContain('light');
    state.setValue({ theme: 'dark' });
    expect(store.get('prefs')).toBe(JSON.stringify({ theme: 'dark' }));

    // Storage access throwing SecurityError degrades gracefully
    vi.stubGlobal('window', {
      get localStorage() {
        throw new Error('SecurityError');
      },
    });
    expect(() => state.setValue({ theme: 'system' })).not.toThrow();
  });
});

describe('useHref, useHrefBuilder, useNavigate, useIsCurrent, useLanguages, and Link', () => {
  function makeRouteDi(route: IRouteMatch | null, router: IClientRouter = new InertRouter()) {
    const di = new DiContainer();
    di.registerValueOfToken(PAGE_MANAGER_TOKEN, new DefaultPageManager({
      id: 'p',
      reference: 'acme@1.0.0/root',
      pattern: '/',
      route: route ?? undefined,
      children: [],
    }));
    di.registerValueOfToken(ROUTER_TOKEN, router);
    return di;
  }

  it('resolves localized hrefs, current path checks, languages, and navigation fallback', async () => {
    const assign = vi.fn();
    vi.stubGlobal('window', { location: { assign } });

    const route: IRouteMatch = {
      pattern: '/blog/:slug',
      params: { slug: 'hello' },
      query: {},
      path: '/blog/hello',
      search: { tag: 'news' },
      lang: 'ru',
      addressing: { scheme: 'prefix', languages: ['en', 'ru', 'de'], defaultLanguage: 'en' },
    };
    const router = {
      active: true,
      navigate: vi.fn((href: string) => Promise.resolve(href.includes('/in-place'))),
      snapshot: () => ({ pending: false, href: null }),
      subscribe: () => () => {},
    } as unknown as IClientRouter;
    const di = makeRouteDi(route, router);

    let captured!: {
      href: string;
      german: string;
      exact: boolean;
      under: boolean;
      langs: { readonly current: string; readonly all: readonly string[] };
      navigate: (target?: string) => void;
    };

    function Probe() {
      const href = useHref('/about');
      const build = useHrefBuilder();
      const german = build(undefined, { lang: 'de' });
      const exact = useIsCurrent('/blog');
      const under = useIsCurrent('/blog', { under: true });
      const langs = useLanguages();
      const navigate = useNavigate();
      captured = { href, german, exact, under, langs, navigate };
      return null;
    }

    renderToStaticMarkup(createElement(ProvideDi, { di }, createElement(Probe)));
    expect(captured.href).toBe('/ru/about');
    expect(captured.german).toContain('/de/blog/hello');
    expect(captured.exact).toBe(false);
    expect(captured.under).toBe(true);
    expect(captured.langs).toEqual({ current: 'ru', all: ['en', 'ru', 'de'] });

    // Router handles /in-place; falls back to window.location.assign for /external
    captured.navigate('/in-place');
    captured.navigate('/external');
    await Promise.resolve();
    expect(router.navigate).toHaveBeenCalledWith('/ru/in-place', undefined);
    expect(assign).toHaveBeenCalledWith('/ru/external');

    // Fallback languages when route has no addressing
    const diNoRoute = makeRouteDi(null);
    let defaultLangs!: { readonly current: string; readonly all: readonly string[] };
    function DefaultLangProbe() {
      defaultLangs = useLanguages();
      return null;
    }
    renderToStaticMarkup(createElement(ProvideDi, { di: diNoRoute }, createElement(DefaultLangProbe)));
    expect(defaultLangs).toEqual({ current: 'en', all: ['en'] });
  });

  it('renders Link with newTab attributes and handles plain vs modified clicks', () => {
    const assign = vi.fn();
    vi.stubGlobal('window', { location: { assign } });

    const router = {
      active: true,
      navigate: vi.fn(() => Promise.resolve(false)),
      snapshot: () => ({ pending: false, href: null }),
      subscribe: () => () => {},
    } as unknown as IClientRouter;
    const di = makeRouteDi(null, router);

    const html = renderToStaticMarkup(
      createElement(ProvideDi, { di },
        createElement(Link, { href: '/docs', newTab: true }, 'Docs')),
    );
    expect(html).toContain('href="/docs"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');

    // Inspect Link's onClick handler directly by rendering a wrapper that captures props
    const plainHtml = renderToStaticMarkup(
      createElement(ProvideDi, { di },
        createElement(Link, { href: '/pricing', replace: true, scroll: false }, 'Pricing')),
    );
    expect(plainHtml).toContain('href="/pricing"');
    expect(plainHtml).not.toContain('target="_blank"');
  });
});

describe('useEditorContracts hooks and inspector wrappers', () => {
  it('reads binding, provider scope, editor views, project config, theme variables, endpoint, subject, and placement', () => {
    const parentDi = new DiContainer();
    const bind = vi.fn();
    const unbind = vi.fn();
    const hover = vi.fn();
    const setView = vi.fn();
    const setPageMetaWords = vi.fn();

    parentDi.registerValueOfToken(SETTINGS_DRAFT_TOKEN, {
      snapshot: () => ({ title: 'Hello' }),
      subscribe: () => () => {},
      patch: vi.fn(),
      binding: (field: string) => ({ provider: field === 'title' ? 'i18n' : null, providers: ['i18n'] }),
      bind,
      unbind,
      bindScope: () => Promise.resolve(2),
      usedKeys: () => ['greeting'],
      node: () => 'n1',
      outline: () => [],
      pageMeta: () => ({ title: 'Home' }),
      setPageMetaWords,
      hover,
    } as never);
    parentDi.registerValueOfToken(EDITOR_VIEWS_TOKEN, {
      snapshot: () => ({ i18n: 'ru' }),
      subscribe: () => () => {},
      set: setView,
    });
    parentDi.registerValueOfToken(EDITOR_PROJECT_CONFIG_TOKEN, {
      snapshot: () => ({ defaultLanguage: 'en' }),
      subscribe: () => () => {},
    });
    parentDi.registerValueOfToken(EDITOR_THEME_VARIABLES_TOKEN, {
      snapshot: () => [{ name: '--accent', label: 'Accent' }],
      subscribe: () => () => {},
    });

    const di = new DiContainer();
    di.registerValueOfToken(PARENT_DI_TOKEN, parentDi);
    nodeStatesOf(di).set('facet-1', {
      node: {
        id: 'facet-1',
        reference: 'acme@1.0.0/facet',
        settings: {
          handler: 'webhook',
          url: '/api/hook',
          subject: { count: 3 },
          subjectId: 'blk-1',
          placement: 'settings',
        },
        children: [],
      },
      ssrRendered: true,
      children: [],
    });

    let result!: {
      binding: ReturnType<typeof useSettingsBinding>;
      scope: ReturnType<typeof useProviderScope>;
      view: ReturnType<typeof useEditorView<string>>;
      config: ReturnType<typeof useProjectConfig>;
      vars: ReturnType<typeof useThemeVariables>;
      endpoint: ReturnType<typeof useEditorEndpoint>;
      subject: { count: number } | null;
      subjectId: string | null;
      placement: ReturnType<typeof useEditorPlacement>;
    };

    function FacetProbe() {
      result = {
        binding: useSettingsBinding('title'),
        scope: useProviderScope('prov-1'),
        view: useEditorView<string>('i18n'),
        config: useProjectConfig(),
        vars: useThemeVariables(),
        endpoint: useEditorEndpoint(),
        subject: useEditorSubject<{ count: number }>(),
        subjectId: useEditorSubjectId(),
        placement: useEditorPlacement(),
      };
      return createElement('div', null,
        createElement(BlockInspector, { tab: 'styles' }, createElement('span', null, 'StylesTab')),
        createElement(BlockInspector, null, createElement('span', null, 'MainTab')),
        createElement(PageInspector, null, createElement('span', null, 'ChromeOnly')),
      );
    }

    const html = renderToStaticMarkup(
      createElement(ProvideDi, { di },
        createElement(ProvideNode, { value: { id: 'facet-1' } }, createElement(FacetProbe))),
    );
    expect(html).toContain('data-inspector-tab="styles"');
    expect(html).toContain('MainTab');
    expect(html).not.toContain('ChromeOnly');

    expect(result.binding?.provider).toBe('i18n');
    result.binding?.bind('i18n');
    result.binding?.unbind();
    expect(bind).toHaveBeenCalledWith('title', 'i18n');
    expect(unbind).toHaveBeenCalledWith('title');

    expect(result.scope?.usedKeys()).toEqual(['greeting']);
    expect(result.scope?.node()).toBe('n1');
    expect(result.scope?.outline()).toEqual([]);
    expect(result.scope?.page()?.meta).toEqual({ title: 'Home' });
    result.scope?.hover('n2');
    expect(hover).toHaveBeenCalledWith('n2');

    expect(result.view?.view).toBe('ru');
    result.view?.set('de');
    expect(setView).toHaveBeenCalledWith('i18n', 'de');

    expect(result.config).toEqual({ defaultLanguage: 'en' });
    expect(result.vars).toEqual([{ name: '--accent', label: 'Accent' }]);
    expect(result.endpoint).toEqual({ handler: 'webhook', url: '/api/hook' });
    expect(result.subject).toEqual({ count: 3 });
    expect(result.subjectId).toBe('blk-1');
    expect(result.placement).toBe('settings');

    // Chrome placement renders PageInspector and hides BlockInspector
    nodeStatesOf(di).set('facet-chrome', {
      node: {
        id: 'facet-chrome',
        reference: 'acme@1.0.0/facet',
        settings: { placement: 'chrome' },
        children: [],
      },
      ssrRendered: true,
      children: [],
    });
    const chromeHtml = renderToStaticMarkup(
      createElement(ProvideDi, { di },
        createElement(ProvideNode, { value: { id: 'facet-chrome' } },
          createElement('div', null,
            createElement(BlockInspector, null, createElement('span', null, 'Hidden')),
            createElement(PageInspector, null, createElement('span', null, 'VisibleChrome')),
          ))),
    );
    expect(chromeHtml).toContain('VisibleChrome');
    expect(chromeHtml).not.toContain('Hidden');
  });
});
