import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from '@mosetta/settings';
import type { IPageDoc } from '@mosetta/content';
import { EditorRequestError } from '../src/errors';
import { EmbeddedEditorRuntime } from '../src/embedded/embeddedRuntime';
import { TelemetryClient } from '../src/telemetry/telemetryClient';
import { TelemetryFormat } from '../src/telemetry/telemetryFormat';
import {
  TelemetryStateStore,
  telemetryStateStore,
  useTelemetryLoading,
  useTelemetryQueryState,
} from '../src/telemetry/telemetryState';

interface IWindowStub {
  location: { href: string; search: string; assign: ReturnType<typeof vi.fn> };
  history: { state: unknown; replaceState: ReturnType<typeof vi.fn> };
  Event: typeof Event;
  dispatchEvent: ReturnType<typeof vi.fn>;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
}

function installWindowStub(initialUrl = 'https://editor.test/telemetry?q=level:error&window=1h'): IWindowStub {
  const parsed = new URL(initialUrl);
  const listeners = new Map<string, Set<() => void>>();
  const stub: IWindowStub = {
    location: {
      href: parsed.href,
      search: parsed.search,
      assign: vi.fn(),
    },
    history: {
      state: { from: 'test' },
      replaceState: vi.fn((_state: unknown, _unused: string, nextUrl: string) => {
        const updated = new URL(nextUrl, 'https://editor.test');
        stub.location.href = updated.href;
        stub.location.search = updated.search;
      }),
    },
    Event,
    dispatchEvent: vi.fn((event: Event) => {
      for (const fn of listeners.get(event.type) ?? []) fn();
      return true;
    }),
    addEventListener: vi.fn((type: string, fn: () => void) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    }),
    removeEventListener: vi.fn((type: string, fn: () => void) => {
      listeners.get(type)?.delete(fn);
    }),
  };
  vi.stubGlobal('window', stub);
  return stub;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('TelemetryStateStore and telemetry hooks', () => {
  it('computes defaultFromForQuery, buildPageHref, navigate, and readError', async () => {
    const now = Date.UTC(2026, 5, 10, 12, 0, 0);
    expect(TelemetryStateStore.defaultFromForQuery('level:error', now)).toBe(new Date(now - 3_600_000).toISOString());
    expect(TelemetryStateStore.defaultFromForQuery('last=24h level:error', now)).toBeUndefined();

    const store = new TelemetryStateStore();
    expect(store.defaultFromFor('level:warn', now)).toBe(new Date(now - 3_600_000).toISOString());

    expect(TelemetryStateStore.buildPageHref({ base: '/', section: 'pipeline', q: '' })).toBe('/telemetry');
    expect(TelemetryStateStore.buildPageHref({ base: '/admin', section: 'events', q: ' level:error ', scopeId: 'ru' }))
      .toBe('/admin/telemetry/events?q=level%3Aerror&scope=ru');
    expect(TelemetryStateStore.buildPageHref({ base: '/', section: 'metrics', q: 'count()', scopeId: 'common' }))
      .toBe('/telemetry/metrics?q=count%28%29');

    // Navigate via active router vs fallback window.location.assign
    const router = { active: true, navigate: vi.fn() };
    TelemetryStateStore.navigate({ href: '/telemetry/events', router });
    expect(router.navigate).toHaveBeenCalledWith('/telemetry/events');

    const win = installWindowStub();
    TelemetryStateStore.navigate({ href: '/telemetry/catalog', router: { active: false, navigate: vi.fn() } });
    expect(win.location.assign).toHaveBeenCalledWith('/telemetry/catalog');

    // readError with offset, without offset, empty JSON, and non-JSON
    const withOffset = new Response(JSON.stringify({ error: { message: 'Unexpected token', offset: 4 } }), { status: 400 });
    expect(await TelemetryStateStore.readError(withOffset, 'Failed')).toBe('Unexpected token (at char 5)');

    const noOffset = new Response(JSON.stringify({ error: { message: 'Forbidden' } }), { status: 403 });
    expect(await TelemetryStateStore.readError(noOffset, 'Failed')).toBe('Forbidden');

    const plainText = new Response('Bad Gateway', { status: 502 });
    expect(await TelemetryStateStore.readError(plainText, 'Load failed')).toBe('Load failed (502)');
  });

  it('tracks URL state, loading counters, refresh revisions, and SSR hook snapshots', () => {
    const store = new TelemetryStateStore();

    // Without window
    expect(store.readUrlState().q).toBe('');
    store.writeUrlState({ q: 'ignored-without-window' });
    expect(store.readUrlState().rev).toBe(0);

    // With window
    const win = installWindowStub('https://editor.test/telemetry?q=level%3Aerror&window=24h#top');
    expect(store.readUrlState().q).toBe('level:error');

    store.writeUrlState({ q: '  kind:http  ' });
    expect(win.history.replaceState).toHaveBeenCalledWith({ from: 'test' }, '', '/telemetry?q=kind%3Ahttp#top');
    expect(store.readUrlState().q).toBe('kind:http');
    expect(store.readUrlState().rev).toBe(1);
    expect(win.dispatchEvent).toHaveBeenCalledTimes(1);

    // Clearing q deletes the param
    store.writeUrlState({ q: '   ' });
    expect(win.location.search).toBe('');
    expect(store.readUrlState().rev).toBe(2);

    // Refresh increments rev and notifies
    store.refresh();
    expect(store.readUrlState().rev).toBe(3);

    // beginFetch is idempotent on finish
    expect(store.isLoading()).toBe(false);
    const finish1 = store.beginFetch();
    const finish2 = store.beginFetch();
    expect(store.isLoading()).toBe(true);
    finish1();
    finish1();
    expect(store.isLoading()).toBe(true);
    finish2();
    expect(store.isLoading()).toBe(false);

    // Render hooks via SSR
    function Probe(props: { query?: string; window?: '15m' | '24h' }) {
      const loading = useTelemetryLoading();
      const state = useTelemetryQueryState({ query: props.query, window: props.window });
      return createElement('div', {
        'data-loading': String(loading),
        'data-q': state.q,
        'data-fixed': String(state.isFixed),
      });
    }

    const done = telemetryStateStore.beginFetch();
    try {
      const fixedHtml = renderToStaticMarkup(createElement(Probe, { query: 'level:error', window: '24h' }));
      expect(fixedHtml).toContain('data-loading="true"');
      expect(fixedHtml).toContain('data-fixed="true"');
      expect(fixedHtml).toContain('last=24h');
    } finally {
      done();
    }

    const urlHtml = renderToStaticMarkup(createElement(Probe, {}));
    expect(urlHtml).toContain('data-loading="false"');
    expect(urlHtml).toContain('data-fixed="false"');
  });
});

describe('TelemetryFormat', () => {
  it('formats dates, timestamps, period labels, metric values, and bucket labels', () => {
    expect(TelemetryFormat.pad2(3)).toBe('03');
    expect(TelemetryFormat.pad2(15)).toBe('15');

    const validDt = TelemetryFormat.formatEventDateTime('2026-06-10T08:05:09.007Z');
    expect(validDt.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(validDt.time).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3}$/);

    expect(TelemetryFormat.formatEventDateTime('bad-date')).toEqual({ date: '—', time: 'bad-date' });
    expect(TelemetryFormat.formatEventDateTime('not-isoT12:34:56.789Z')).toEqual({
      date: 'not-iso',
      time: '12:34:56.789',
    });

    expect(TelemetryFormat.formatUsedAt('2026-06-10T08:05:09.000Z')).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(TelemetryFormat.formatUsedAt('not-a-date')).toBe('not-a-date');

    expect(TelemetryFormat.formatPeriodLabel({ isAll: true })).toBe('All time');
    expect(TelemetryFormat.formatPeriodLabel({ isAll: false })).toBe('Custom time');

    const t1 = new Date(2026, 5, 10, 9, 15).getTime();
    const t2 = new Date(2026, 5, 10, 11, 30).getTime();
    const t3 = new Date(2026, 5, 12, 14, 0).getTime();
    expect(TelemetryFormat.formatPeriodLabel({ isAll: false, fromMs: t1, toMs: t2 })).toBe('09:15 – 11:30');
    expect(TelemetryFormat.formatPeriodLabel({ isAll: false, fromMs: t1, toMs: t3 })).toBe('Jun 10, 09:15 – Jun 12, 14:00');
    expect(TelemetryFormat.formatPeriodLabel({ isAll: false, fromMs: t1 })).toBe('≥ Jun 10, 09:15');
    expect(TelemetryFormat.formatPeriodLabel({ isAll: false, toMs: t2 })).toBe('≤ Jun 10, 11:30');

    expect(TelemetryFormat.formatMetricValue(undefined, { key: 'c', label: 'Count' })).toBe('0');
    expect(TelemetryFormat.formatMetricValue(42, { key: 'p95', label: 'p95', unit: 'ms' })).toBe('42ms');
    expect(TelemetryFormat.formatMetricValue(42, { key: 'c', label: 'Count' })).toBe('42');
    expect(TelemetryFormat.formatMetricValue('ok', { key: 's', label: 'Status' })).toBe('ok');

    expect(TelemetryFormat.shortBucketLabel('2026-06-10T14:25:30.000Z')).toBe('14:25:30.000Z');
    expect(TelemetryFormat.shortBucketLabel('bucket-1')).toBe('bucket-1');
  });

  it('copies text via Clipboard API and falls back to legacy textarea execCommand', async () => {
    const writeText = vi.fn(() => Promise.resolve(undefined));
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    expect(await TelemetryFormat.copyText('hello')).toBe(true);
    expect(writeText).toHaveBeenCalledWith('hello');

    // Clipboard API rejects -> falls back to document.execCommand
    writeText.mockRejectedValueOnce(new Error('denied'));
    const textarea = { value: '', style: { position: '', opacity: '' }, select: vi.fn() };
    const docStub = {
      createElement: vi.fn(() => textarea),
      body: { appendChild: vi.fn(), removeChild: vi.fn() },
      execCommand: vi.fn(() => true),
    };
    vi.stubGlobal('document', docStub);
    expect(await TelemetryFormat.copyText('fallback-text')).toBe(true);
    expect(textarea.value).toBe('fallback-text');
    expect(textarea.select).toHaveBeenCalledOnce();
    expect(docStub.body.removeChild).toHaveBeenCalledWith(textarea);

    // Legacy execCommand throws -> returns false
    vi.stubGlobal('navigator', {});
    docStub.execCommand.mockImplementationOnce(() => {
      throw new Error('blocked');
    });
    expect(await TelemetryFormat.copyText('blocked')).toBe(false);

    // No navigator clipboard and no document -> returns false
    vi.stubGlobal('document', undefined);
    expect(await TelemetryFormat.copyText('headless')).toBe(false);
  });
});

describe('TelemetryClient', () => {
  it('calls schema, pipeline, events, aggregate, emit, and tailUrl endpoints and surfaces typed errors', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, init });
      if (url.includes('/schema')) return Promise.resolve(Response.json({ version: 1, events: [] }));
      if (url.includes('/pipeline')) return Promise.resolve(Response.json({ stages: [], edges: [], totals: {} }));
      if (url.includes('/query')) return Promise.resolve(Response.json({ events: [], nextCursor: null }));
      if (url.includes('/aggregate')) return Promise.resolve(Response.json({ columns: [], rows: [] }));
      if (url.includes('/emit')) return Promise.resolve(new Response(null, { status: 204 }));
      return Promise.resolve(new Response('Not Found', { status: 404 }));
    });

    const client = new TelemetryClient('https://host.test/__mosetta/telemetry', fetchImpl);

    await client.fetchSchema();
    expect(calls[0].url).toBe('https://host.test/__mosetta/telemetry/schema');
    expect(calls[0].init?.credentials).toBe('include');

    await client.fetchPipeline({ query: 'level:error' });
    const pipelineUrl = new URL(calls[1].url);
    expect(pipelineUrl.pathname).toBe('/__mosetta/telemetry/pipeline');
    expect(pipelineUrl.searchParams.get('q')).toBe('level:error');
    expect(pipelineUrl.searchParams.get('from')).toBeTruthy();

    // Explicit last=24h omits default from
    await client.fetchEvents({ query: 'last=24h kind:http', limit: 25 });
    const eventsUrl = new URL(calls[2].url);
    expect(eventsUrl.pathname).toBe('/__mosetta/telemetry/query');
    expect(eventsUrl.searchParams.get('from')).toBeNull();
    expect(eventsUrl.searchParams.get('limit')).toBe('25');

    // Aggregate always includes q param even if empty
    await client.fetchAggregate({ query: '' });
    const aggUrl = new URL(calls[3].url);
    expect(aggUrl.pathname).toBe('/__mosetta/telemetry/aggregate');
    expect(aggUrl.searchParams.has('q')).toBe(true);

    // Emit succeeds and swallows errors silently
    await client.emitEvent({
      name: 'query.run',
      tileBrand: '@mosetta/editor',
      tileName: 'telemetry',
      route: '/telemetry',
      attrs: { count: 1 },
    });
    expect(calls[4].init?.method).toBe('POST');
    expect(calls[4].init?.keepalive).toBe(true);

    fetchImpl.mockRejectedValueOnce(new Error('network down'));
    await expect(client.emitEvent({
      name: 'query.run',
      tileBrand: '@mosetta/editor',
      tileName: 'telemetry',
      route: '/telemetry',
      attrs: {},
    })).resolves.toBeUndefined();

    // tailUrl
    expect(client.tailUrl('')).toBe('https://host.test/__mosetta/telemetry/tail');
    expect(client.tailUrl(' level:error ')).toBe('https://host.test/__mosetta/telemetry/tail?q=level%3Aerror');

    // Error response throws EditorRequestError with parsed offset
    fetchImpl.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: 'Bad filter', offset: 2 } }), { status: 400 }),
    );
    await expect(client.fetchPipeline({ query: 'bad' })).rejects.toThrow(EditorRequestError);

    fetchImpl.mockResolvedValueOnce(new Response('oops', { status: 500 }));
    await expect(client.fetchSchema()).rejects.toMatchObject({
      status: 500,
      message: 'Telemetry schema request failed (500)',
    });
  });
});

describe('EmbeddedEditorRuntime', () => {
  const initialDoc: IPageDoc = {
    id: 'home',
    reference: EmbeddedEditorRuntime.tileRef('demo', 'hero', '1.0.0'),
    pattern: '/',
    children: [
      {
        id: 'hero-1',
        reference: EmbeddedEditorRuntime.tileRef('demo', 'hero', '1.0.0'),
        settings: { heading: 'Hello' },
        children: [],
      },
    ],
  };

  it('builds catalog with Zod settings schemas, constructs isolated runtime, loads modules, resets, and disposes', async () => {
    const refs = EmbeddedEditorRuntime.editorRefsFor('1.2.3');
    expect(refs).toEqual({
      canvas: '@mosetta/editor@1.2.3/canvas',
      tree: '@mosetta/editor@1.2.3/treeView',
      bridge: '@mosetta/editor@1.2.3/previewBridge',
    });

    const heroComp = { Component: () => null };
    const editorModules = {
      canvas: { Component: () => null },
      treeView: { Component: () => null },
      previewBridge: { Component: () => null },
    };

    const bundle = EmbeddedEditorRuntime.buildCatalog({
      palette: { brand: 'demo', version: '1.0.0', title: 'Demo Kit', description: 'Demo palette' },
      tiles: [
        { name: 'hero', component: heroComp, schema: z.object({ heading: z.string() }) },
        { name: 'plain', component: { Component: () => null } },
      ],
      editorRefs: refs,
      editorModules,
    });
    expect(bundle.catalog).toHaveLength(2);
    expect(bundle.catalog[0].settings).toBeDefined();
    expect(bundle.catalog[1].settings).toBeUndefined();
    expect(bundle.distributions[0]).toMatchObject({
      namespace: 'demo',
      version: '1.0.0',
      title: 'Demo Kit',
      description: 'Demo palette',
      base: true,
    });
    expect(bundle.modules[refs.canvas]).toBe(editorModules.canvas);

    const onPublish = vi.fn();
    const runtime = new EmbeddedEditorRuntime({
      palette: { brand: 'demo', version: '1.0.0', title: 'Demo Kit' },
      tiles: [{ name: 'hero', component: heroComp }],
      initialDoc,
      editorRefs: refs,
      editorModules,
      outerHolder: null,
      onPublish,
    });

    await expect(runtime.loadEditorModules()).resolves.toBeUndefined();
    expect(runtime.session.snapshot().pageName).toBe('home');

    const updatedDoc: IPageDoc = {
      ...initialDoc,
      children: [{ ...initialDoc.children[0], settings: { heading: 'Updated' } }],
    };
    runtime.reset(updatedDoc);
    expect(runtime.backend.getLiveDoc().children[0].settings).toEqual({ heading: 'Updated' });

    runtime.dispose();
  });
});
