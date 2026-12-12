// @vitest-environment jsdom
import { act, createElement, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IPageDoc } from '@mosetta/content';
import { DI_CONTAINER_TOKEN, DiContainer, GlobalScope } from '@mosetta/di';
import { nodeStatesOf, ProvideDi, ProvideDiScope, ProvideNode } from '@mosetta/react/internal';
import { PAGE_MANAGER_TOKEN, ROUTER_TOKEN } from '@mosetta/runtime/client';
import type { IAggregateResult, IPipelineResult, ITelemetryEvent, ITelemetryQueryResult } from '@mosetta/telemetry';
import type { IProjectTelemetryCatalog } from '@mosetta/telemetry/schema';
import { EmbeddedEditor, EmbeddedEditorRuntime } from '../src/embedded/embeddedEditor';
import { telemetryStateStore } from '../src/telemetry/telemetryState';
import hostFallbackTile from '../tiles/hostFallback/hostFallback.component';
import telemetryCatalogTile from '../tiles/telemetryCatalog/telemetryCatalog.component';
import telemetryEventsTile from '../tiles/telemetryEvents/telemetryEvents.component';
import telemetryKpisTile from '../tiles/telemetryKpis/telemetryKpis.component';
import telemetryMetricsTile from '../tiles/telemetryMetrics/telemetryMetrics.component';
import telemetryPipelineTile from '../tiles/telemetryPipeline/telemetryPipeline.component';
import telemetryQueryBarTile from '../tiles/telemetryQueryBar/telemetryQueryBar.component';
import { PROJECT_INFO_PATH, ProjectInfoStore } from '../tiles/workbench/projectInfo';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

interface IMountedHarness {
  readonly container: HTMLDivElement;
  readonly root: Root;
  readonly navigate: ReturnType<typeof vi.fn>;
  unmount: () => Promise<void>;
}

const activeHarnesses: IMountedHarness[] = [];

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function mountTile(
  Component: ComponentType,
  options: {
    readonly settings?: Record<string, unknown>;
    readonly error?: Error;
    readonly nodeId?: string;
  } = {},
): IMountedHarness {
  const di = new DiContainer();
  if (!di.hasByToken(DI_CONTAINER_TOKEN, GlobalScope.singleton())) {
    di.registerValueOfToken(DI_CONTAINER_TOKEN, di);
  }
  const currentPage = {
    id: 'workbench-telemetry',
    reference: 'test@1.0.0/root',
    children: [],
    route: {
      path: window.location.pathname,
      pattern: '/workbench/telemetry',
      params: {},
      query: {},
    },
  };
  di.registerValueOfToken(PAGE_MANAGER_TOKEN, {
    getCurrentPage: () => currentPage,
    subscribe: () => () => undefined,
  } as never);
  const navigate = vi.fn();
  const routerSnapshot = { pending: false, href: window.location.pathname };
  di.registerValueOfToken(ROUTER_TOKEN, {
    active: true,
    navigate,
    prefetch: vi.fn(),
    href: (p: string) => p,
    snapshot: () => routerSnapshot,
    subscribe: () => () => undefined,
  } as never);

  const nodeId = options.nodeId ?? 'test-node';
  nodeStatesOf(di).set(nodeId, {
    node: {
      id: nodeId,
      reference: 'test@1.0.0/tile',
      settings: options.settings ?? {},
      children: [],
    },
    ssrRendered: false,
    children: [],
  });

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);

  act(() => {
    root.render(
      createElement(
        ProvideDi,
        { di },
        createElement(
          ProvideDiScope,
          { scope: GlobalScope.singleton() },
          createElement(
            ProvideNode,
            { value: { id: nodeId, error: options.error } },
            createElement(Component),
          ),
        ),
      ),
    );
  });

  const harness: IMountedHarness = {
    container,
    root,
    navigate,
    unmount() {
      act(() => {
        root.unmount();
      });
      container.remove();
      return Promise.resolve();
    },
  };
  activeHarnesses.push(harness);
  return harness;
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function stubProjectFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  telemetryEndpoint: string | null = '/__mosetta__/telemetry',
): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === PROJECT_INFO_PATH || url.endsWith(PROJECT_INFO_PATH)) {
      return Response.json({
        host: 'shop.mosetta.dev',
        publicOrigin: 'https://shop.mosetta.dev',
        pages: [],
        signedIn: null,
        authOrigin: null,
        platformOrigin: null,
        disabledDistributions: [],
        capabilities: telemetryEndpoint ? { telemetry: telemetryEndpoint } : {},
        icon: null,
      });
    }
    return handler(url, init);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

beforeEach(() => {
  ProjectInfoStore.reset();
  localStorage.clear();
  window.history.replaceState(null, '', '/workbench/telemetry');
});

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const harness = activeHarnesses.pop();
    if (harness) await harness.unmount();
  }
  ProjectInfoStore.reset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('UI surfaces coverage (jsdom)', () => {
  it('@ui:editor.embedded.mount-and-controls mounts tree and canvas panes, switches mobile tabs, applies theme, hides header, and resets page', () => {
    const initialDoc: IPageDoc = {
      id: 'home',
      reference: EmbeddedEditorRuntime.tileRef('demo', 'hero', '1.0.0'),
      pattern: '/',
      children: [
        {
          id: 'hero-1',
          reference: EmbeddedEditorRuntime.tileRef('demo', 'hero', '1.0.0'),
          settings: { heading: 'Welcome' },
          children: [],
        },
      ],
    };

    const editorModules = {
      canvas: { Component: () => createElement('div', { 'data-test-id': 'stub-canvas' }, 'Canvas Pane') },
      treeView: { Component: () => createElement('div', { 'data-test-id': 'stub-tree' }, 'Tree Pane') },
      previewBridge: { Component: () => null },
    };

    const onReset = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    activeHarnesses.push({
      container,
      root,
      navigate: vi.fn(),
      unmount() {
        act(() => {
          root.unmount();
        });
        container.remove();
        return Promise.resolve();
      },
    });

    const baseProps = {
      palette: { brand: 'demo', version: '1.0.0', title: 'Demo Kit' },
      tiles: [{ name: 'hero', component: { Component: () => null } }],
      initialDoc,
      editorVersion: '1.0.0',
      editorModules,
      onReset,
      height: 640,
      theme: 'light' as const,
    };

    const outerDi = new DiContainer();
    act(() => {
      root.render(createElement(ProvideDi, { di: outerDi }, createElement(EmbeddedEditor, baseProps)));
    });

    const editorEl = container.querySelector<HTMLElement>('[data-test-id="embedded-editor"]');
    expect(editorEl).not.toBeNull();
    expect(editorEl?.dataset.theme).toBe('light');
    expect(editorEl?.style.height).toBe('640px');
    expect(container.textContent).toContain('mosetta workbench');
    expect(container.textContent).toContain('home\u00A0· live rev 1\u00A0· live sandbox');
    expect(container.querySelector('[data-test-id="stub-tree"]')?.textContent).toBe('Tree Pane');
    expect(container.querySelector('[data-test-id="stub-canvas"]')?.textContent).toBe('Canvas Pane');

    const bodyEl = container.querySelector('.mosetta-embedded-editor__body');
    expect(bodyEl?.className).toContain('mosetta-embedded-editor__body--canvas');

    const buttons = Array.from(container.querySelectorAll('button'));
    const treeBtn = buttons.find((b) => b.textContent === 'Tree');
    const canvasBtn = buttons.find((b) => b.textContent === 'Canvas');
    expect(treeBtn).toBeDefined();
    expect(canvasBtn).toBeDefined();

    act(() => {
      treeBtn?.click();
    });
    expect(container.querySelector('.mosetta-embedded-editor__body')?.className).toContain('mosetta-embedded-editor__body--tree');
    expect(treeBtn?.className).toContain('is-on');

    act(() => {
      canvasBtn?.click();
    });
    expect(container.querySelector('.mosetta-embedded-editor__body')?.className).toContain('mosetta-embedded-editor__body--canvas');

    const resetBtn = container.querySelector<HTMLButtonElement>('[data-test-id="embedded-editor-reset"]');
    act(() => {
      resetBtn?.click();
    });
    expect(onReset).toHaveBeenCalledTimes(1);

    act(() => {
      root.render(
        createElement(
          ProvideDi,
          { di: outerDi },
          createElement(EmbeddedEditor, { ...baseProps, theme: 'dark', hideHeader: true }),
        ),
      );
    });
    expect(container.querySelector('.mosetta-embedded-editor__chrome')).toBeNull();
    expect(document.documentElement.dataset.mosettaEmbeddedTheme).toBe('dark');
  });

  it('@ui:workbench.host-fallback.error-display renders user-friendly failure notice with caught error message in tooltip', () => {
    const withError = mountTile(hostFallbackTile.Component, {
      error: new Error('Block render boom'),
    });
    const failedEl = withError.container.querySelector<HTMLElement>('[data-host-failed]');
    expect(failedEl).not.toBeNull();
    expect(failedEl?.textContent).toContain('Could not render this');
    expect(failedEl?.getAttribute('data-tooltip')).toBe('Block render boom');

    const withoutError = mountTile(hostFallbackTile.Component, { nodeId: 'fallback-empty' });
    const emptyEl = withoutError.container.querySelector<HTMLElement>('[data-host-failed]');
    expect(emptyEl?.textContent).toContain('Could not render this');
    expect(emptyEl?.getAttribute('data-tooltip')).toBe('');
  });

  it('@ui:workbench.telemetry-catalog.browse-and-filter loads palette and host event groups, filters by search text, and surfaces fetch errors', async () => {
    const catalogPayload: IProjectTelemetryCatalog = {
      schemaHash: 'h9f2a',
      events: [
        {
          name: 'checkout.started',
          stage: 'client',
          description: 'Visitor entered checkout',
          fields: { currency: { type: 'enum', values: ['USD', 'EUR'] } },
        },
        {
          name: 'request.end',
          stage: 'edge',
          description: 'Edge response finished',
          fields: { duration: { type: 'number', unit: 'ms' } },
        },
      ],
      groups: [
        {
          source: 'palette',
          brand: 'shop',
          tileName: 'checkout',
          version: '2.1.0',
          events: [
            {
              name: 'checkout.started',
              stage: 'client',
              description: 'Visitor entered checkout',
              fields: { currency: { type: 'enum', values: ['USD', 'EUR'] } },
            },
          ],
        },
        {
          source: 'host',
          brand: 'mosetta-host',
          events: [
            {
              name: 'request.end',
              stage: 'edge',
              description: 'Edge response finished',
              fields: { duration: { type: 'number', unit: 'ms' } },
            },
          ],
        },
      ],
    };

    let shouldFail = false;
    stubProjectFetch((url) => {
      if (url.includes('/schema')) {
        if (shouldFail) return new Response('Schema unavailable', { status: 503 });
        return Response.json(catalogPayload);
      }
      return new Response('Not found', { status: 404 });
    });

    const harness = mountTile(telemetryCatalogTile.Component);
    await flushMicrotasks();

    expect(harness.container.querySelector('[data-test-id="telemetry-catalog"]')).not.toBeNull();
    expect(harness.container.textContent).toContain('2 total events\u00A0· 1 from connected palettes\u00A0· schema #h9f2a');
    expect(harness.container.querySelector('[data-test-id="telemetry-catalog-palettes"]')?.textContent).toContain('checkout.started');
    expect(harness.container.querySelector('[data-test-id="telemetry-catalog-host"]')?.textContent).toContain('request.end');

    const filterInput = harness.container.querySelector<HTMLInputElement>('[data-test-id="telemetry-catalog-filter"]');
    expect(filterInput).not.toBeNull();

    act(() => {
      if (filterInput) setInputValue(filterInput, 'checkout');
    });
    expect(harness.container.querySelector('[data-test-id="telemetry-catalog-palettes"]')?.textContent).toContain('checkout.started');
    expect(harness.container.querySelector('[data-test-id="telemetry-catalog-host"]')?.textContent).toContain('No built-in host events match the filter.');

    act(() => {
      if (filterInput) setInputValue(filterInput, 'nonexistent-event');
    });
    expect(harness.container.querySelector('[data-test-id="telemetry-catalog-palettes"]')?.textContent).toContain('No connected palette events match the filter.');

    shouldFail = true;
    act(() => {
      telemetryStateStore.refresh();
    });
    await flushMicrotasks();
    expect(harness.container.querySelector('.tel-error')?.textContent).toContain('Telemetry schema request failed (503)');
  });

  it('@ui:workbench.telemetry-events.table-and-live-tail loads rows, expands details, appends filters, toggles live tail SSE stream, and surfaces errors', async () => {
    const sampleEvent: ITelemetryEvent = {
      ts: '2026-06-10T10:15:30.123Z',
      stage: 'edge',
      kind: 'event',
      level: 'info',
      name: 'request.end',
      route: '/pricing',
      path: '/pricing',
      tileName: 'pricingCard',
      tileSide: 'component',
      durationMs: 42,
      statusCode: 200,
      traceId: 'trace-1234567890abcdef',
      message: 'Served pricing',
      attrs: { region: 'iad' },
    };

    const incomingEvent: ITelemetryEvent = {
      ...sampleEvent,
      ts: '2026-06-10T10:15:35.000Z',
      name: 'checkout.click',
      stage: 'client',
      route: '/checkout',
      message: 'Live click',
    };

    const openedSources: Array<{ url: string; closed: boolean; onmessage: ((ev: MessageEvent) => void) | null; close: () => void }> = [];
    class MockEventSource {
      onmessage: ((ev: MessageEvent) => void) | null = null;

      closed = false;

      constructor(public readonly url: string) {
        openedSources.push(this);
      }

      close(): void {
        this.closed = true;
      }
    }
    vi.stubGlobal('EventSource', MockEventSource);

    let failQuery = false;
    stubProjectFetch((url) => {
      if (url.includes('/query')) {
        if (failQuery) return new Response('Query failed', { status: 500 });
        const payload: ITelemetryQueryResult = {
          events: [sampleEvent],
          total: 1,
          hasMore: false,
        };
        return Response.json(payload);
      }
      return new Response('Not found', { status: 404 });
    });

    const harness = mountTile(telemetryEventsTile.Component, {
      settings: { query: '', limit: 150, showLiveTail: true },
    });
    await flushMicrotasks();

    expect(harness.container.textContent).toContain('Showing 1 of 1 events');
    const row = harness.container.querySelector<HTMLTableRowElement>('tr.tel-row');
    expect(row).not.toBeNull();

    // Expand row details
    act(() => {
      row?.click();
    });
    expect(harness.container.querySelectorAll('tbody tr').length).toBe(2);

    // Click event name chip to append filter to URL state
    const eventChip = Array.from(harness.container.querySelectorAll<HTMLButtonElement>('button.tel-chip'))
      .find((b) => b.textContent === 'request.end');
    act(() => {
      eventChip?.click();
    });
    await flushMicrotasks();
    expect(telemetryStateStore.readUrlState().q).toContain('event=request.end');

    // Toggle Live Tail on and push an SSE frame
    const liveBtn = harness.container.querySelector<HTMLButtonElement>('[data-test-id="telemetry-live-toggle"]');
    expect(liveBtn?.textContent).toBe('Live Tail');
    act(() => {
      liveBtn?.click();
    });
    expect(liveBtn?.textContent).toBe('Live Tail: ON');
    expect(openedSources).toHaveLength(1);

    act(() => {
      openedSources[0].onmessage?.(new MessageEvent('message', { data: JSON.stringify([incomingEvent]) }));
    });
    expect(harness.container.textContent).toContain('Showing 2 of 2 events');
    expect(harness.container.textContent).toContain('checkout.click');

    // Toggle Live Tail off closes EventSource
    act(() => {
      liveBtn?.click();
    });
    expect(openedSources[0].closed).toBe(true);
    expect(liveBtn?.textContent).toBe('Live Tail');

    // Error state
    failQuery = true;
    act(() => {
      telemetryStateStore.refresh();
    });
    await flushMicrotasks();
    expect(harness.container.querySelector('.tel-error')?.textContent).toContain('Events query failed (500)');
  });

  it('@ui:workbench.telemetry-kpis.summary-and-error-state displays traces, visitors, events, and highlighted error count, and shows fetch errors', async () => {
    let failPipeline = false;
    stubProjectFetch((url) => {
      if (url.includes('/pipeline')) {
        if (failPipeline) return new Response('Unavailable', { status: 502 });
        const payload: IPipelineResult = {
          rootTraces: 42,
          rootVisitors: 17,
          totalEvents: 310,
          totalErrors: 3,
          routes: ['/'],
          nodes: [],
          edges: [],
        };
        return Response.json(payload);
      }
      return new Response('Not found', { status: 404 });
    });

    const harness = mountTile(telemetryKpisTile.Component, { settings: { query: '' } });
    await flushMicrotasks();

    const values = Array.from(harness.container.querySelectorAll('.tel-kpi__value')).map((el) => el.textContent);
    expect(values).toEqual(['42', '17', '310', '3']);
    expect(harness.container.querySelector('.tel-kpi__value--error')?.textContent).toBe('3');

    failPipeline = true;
    act(() => {
      telemetryStateStore.refresh();
    });
    await flushMicrotasks();
    expect(harness.container.querySelector('.tel-error')?.textContent).toContain('Pipeline load failed (502)');
  });

  it('@ui:workbench.telemetry-metrics.presets-and-visualizations switches presets, renders table/timeseries/scalar results with drill-down, and surfaces errors', async () => {
    const tableResult: IAggregateResult = {
      kind: 'table',
      totalEvents: 120,
      columns: [
        { key: 'route', label: 'route', role: 'group' },
        { key: 'count', label: 'count', role: 'metric' },
      ],
      rows: [
        { route: '/home', count: 80 },
        { route: '/about', count: 40 },
      ],
    };

    const timeseriesResult: IAggregateResult = {
      kind: 'timeseries',
      totalEvents: 60,
      columns: [
        { key: '_bucket', label: 'time', role: 'group' },
        { key: 'count', label: 'count', role: 'metric' },
      ],
      rows: [
        { _bucket: '2026-06-10T10:00:00.000Z', count: 25 },
        { _bucket: '2026-06-10T10:05:00.000Z', count: 35 },
      ],
    };

    const scalarResult: IAggregateResult = {
      kind: 'scalar',
      totalEvents: 15,
      columns: [{ key: 'count', label: 'count', role: 'metric' }],
      rows: [{ count: 15 }],
    };

    let mode: 'table' | 'timeseries' | 'scalar' | 'error' = 'table';
    stubProjectFetch((url) => {
      if (url.includes('/aggregate')) {
        if (mode === 'error') return new Response('Bad aggregate', { status: 400 });
        if (mode === 'timeseries') return Response.json(timeseriesResult);
        if (mode === 'scalar') return Response.json(scalarResult);
        return Response.json(tableResult);
      }
      return new Response('Not found', { status: 404 });
    });

    const harness = mountTile(telemetryMetricsTile.Component, {
      settings: { query: '', showPresets: true },
    });
    await flushMicrotasks();

    expect(harness.container.querySelector('[data-test-id="telemetry-metrics-bars"]')).not.toBeNull();
    expect(harness.container.textContent).toContain('120 matched events\u00A0· 2 rows');

    // Drill down by clicking a bar row
    const barButton = harness.container.querySelector<HTMLElement>('[data-test-id="telemetry-metrics-bars"] button, [data-test-id="telemetry-metrics-bars"] .tel-bar-row');
    expect(barButton).not.toBeNull();
    act(() => {
      barButton?.click();
    });
    expect(harness.navigate).toHaveBeenCalledWith(expect.stringContaining('/telemetry/events'));

    // Switch preset -> timeseries
    mode = 'timeseries';
    const tsPreset = Array.from(harness.container.querySelectorAll<HTMLButtonElement>('.tel-presets button'))
      .find((b) => b.textContent === 'Traffic over time (5m)');
    act(() => {
      tsPreset?.click();
    });
    await flushMicrotasks();
    expect(harness.container.querySelector('[data-test-id="telemetry-metrics-timeseries"]')).not.toBeNull();

    // Scalar result
    mode = 'scalar';
    act(() => {
      telemetryStateStore.refresh();
    });
    await flushMicrotasks();
    expect(harness.container.querySelector('[data-test-id="telemetry-metrics-scalar"]')).not.toBeNull();
    expect(harness.container.querySelector('[data-test-id="telemetry-metrics-scalar"]')?.textContent).toContain('15');

    // Error state
    mode = 'error';
    act(() => {
      telemetryStateStore.refresh();
    });
    await flushMicrotasks();
    expect(harness.container.querySelector('.tel-error')?.textContent).toContain('Aggregate query failed (400)');
  });

  it('@ui:workbench.telemetry-pipeline.stages-and-drilldown renders empty state, stage nodes, drills down to filtered events, and surfaces errors', async () => {
    const emptyPipeline: IPipelineResult = {
      rootTraces: 0,
      rootVisitors: 0,
      totalEvents: 0,
      totalErrors: 0,
      routes: [],
      nodes: [],
      edges: [],
    };

    const populatedPipeline: IPipelineResult = {
      rootTraces: 20,
      rootVisitors: 12,
      totalEvents: 40,
      totalErrors: 1,
      routes: ['/'],
      nodes: [
        {
          name: 'request.start',
          stage: 'edge',
          traces: 20,
          events: 20,
          errors: 0,
          shareOfRoot: 100,
          p50Ms: 5,
          p95Ms: 12,
        },
        {
          name: 'ssr.render',
          stage: 'ssr',
          traces: 18,
          events: 18,
          errors: 1,
          shareOfRoot: 90,
          p50Ms: 22,
          p95Ms: 64,
        },
      ],
      edges: [
        { from: 'request.start', to: 'ssr.render', traces: 18, errors: 1 },
      ],
    };

    let state: 'empty' | 'populated' | 'error' = 'empty';
    stubProjectFetch((url) => {
      if (url.includes('/pipeline')) {
        if (state === 'error') return new Response('Pipeline error', { status: 500 });
        return Response.json(state === 'empty' ? emptyPipeline : populatedPipeline);
      }
      return new Response('Not found', { status: 404 });
    });

    const harness = mountTile(telemetryPipelineTile.Component, {
      settings: { query: '', title: 'Route Pipeline' },
    });
    await flushMicrotasks();

    expect(harness.container.textContent).toContain('Route Pipeline');
    expect(harness.container.textContent).toContain('No traced events yet for the current query.');

    state = 'populated';
    act(() => {
      telemetryStateStore.refresh();
    });
    await flushMicrotasks();

    expect(harness.container.querySelector('[data-test-id="telemetry-pipeline-svg"]')).not.toBeNull();
    const ssrNode = harness.container.querySelector<SVGGElement>('[data-test-id="telemetry-node-ssr.render"]');
    expect(ssrNode).not.toBeNull();
    act(() => {
      ssrNode?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(harness.navigate).toHaveBeenCalledWith(expect.stringContaining('event%3Dssr.render'));

    state = 'error';
    act(() => {
      telemetryStateStore.refresh();
    });
    await flushMicrotasks();
    expect(harness.container.querySelector('.tel-error')?.textContent).toContain('Pipeline load failed (500)');
  });

  it('@ui:workbench.telemetry-query-bar.query-and-recents shows unavailable notice without capability, validates/submits queries, applies chips, pins period, and manages recents', async () => {
    // 1. Unavailable notice when host has no telemetry capability
    stubProjectFetch(() => new Response('Not found', { status: 404 }), null);
    const unavailable = mountTile(telemetryQueryBarTile.Component);
    await flushMicrotasks();
    expect(unavailable.container.querySelector('[data-test-id="telemetry-unavailable"]')).not.toBeNull();
    expect(unavailable.container.textContent).toContain('Telemetry is not enabled on this host');
    await unavailable.unmount();

    // 2. Active query bar with telemetry capability
    ProjectInfoStore.reset();
    stubProjectFetch((url) => {
      if (url.includes('/schema')) {
        return Response.json({ schemaHash: 's1', events: [], groups: [] } satisfies IProjectTelemetryCatalog);
      }
      if (url.includes('/emit')) {
        return new Response(null, { status: 204 });
      }
      return new Response('Not found', { status: 404 });
    }, '/__mosetta__/telemetry');

    const harness = mountTile(telemetryQueryBarTile.Component, {
      settings: { showNav: true, activeTab: 'events' },
    });
    await flushMicrotasks();

    expect(harness.container.querySelector('[data-test-id="telemetry-query-bar"]')).not.toBeNull();
    expect(harness.container.querySelector('[data-test-id="telemetry-nav-events"]')?.className).toContain('tel-nav__link--active');

    const input = harness.container.querySelector<HTMLInputElement>('[data-test-id="telemetry-query-input"]');
    const runBtn = harness.container.querySelector<HTMLButtonElement>('[data-test-id="telemetry-query-run"]');
    expect(input).not.toBeNull();
    expect(runBtn).not.toBeNull();

    // Invalid query disables Run and displays syntax error on blur
    act(() => {
      if (input) setInputValue(input, 'level="unterminated');
    });
    act(() => {
      input?.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
    });
    expect(runBtn?.disabled).toBe(true);
    expect(harness.container.querySelector('[data-test-id="telemetry-query-error"]')).not.toBeNull();

    // Valid query enables Run, submits, and saves to Recents
    act(() => {
      if (input) setInputValue(input, 'level=error');
    });
    expect(runBtn?.disabled).toBe(false);

    const form = harness.container.querySelector<HTMLFormElement>('form.tel-bar');
    act(() => {
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flushMicrotasks();
    expect(telemetryStateStore.readUrlState().q).toBe('level=error');

    // Pin period button replaces relative time with exact UTC range
    const periodBtn = harness.container.querySelector<HTMLButtonElement>('[data-test-id="telemetry-query-period"]');
    act(() => {
      periodBtn?.click();
    });
    await flushMicrotasks();
    expect(telemetryStateStore.readUrlState().q).toContain('ts>=');

    // Clear button resets query
    const clearBtn = harness.container.querySelector<HTMLButtonElement>('[data-test-id="telemetry-query-clear"]');
    expect(clearBtn).not.toBeNull();
    act(() => {
      clearBtn?.click();
    });
    await flushMicrotasks();
    expect(telemetryStateStore.readUrlState().q).toBe('');

    // Recents modal opens and allows re-selecting saved query
    const recentsBtn = harness.container.querySelector<HTMLButtonElement>('[data-test-id="telemetry-recents-open"]');
    expect(recentsBtn?.textContent).toContain('Recents (');
    act(() => {
      recentsBtn?.click();
    });
    const recentRow = Array.from(harness.container.querySelectorAll<HTMLTableRowElement>('tr.tel-row'))
      .find((r) => r.querySelector('.tel-recents__query')?.textContent === 'level=error');
    expect(recentRow).not.toBeNull();
    act(() => {
      recentRow?.click();
    });
    await flushMicrotasks();
    expect(telemetryStateStore.readUrlState().q).toBe('level=error');
  });
});
