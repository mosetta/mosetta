// @vitest-environment jsdom
import { WorkbenchAddress } from '../tiles/workbench/workbenchAddress';
import { PREVIEW_PROJECT_INFO, type IProjectInfo } from '../tiles/workbench/projectInfo';
import { TelemetryWorkbenchContent } from '../tiles/telemetryWorkspace/telemetryWorkbenchContent';
import { datasetCsv } from '../tiles/telemetryWorkspace/datasetView';
import { TelemetryAlertBadge } from '../tiles/telemetryWorkspace/activeTelemetryAlerts';
import { DI_CONTAINER_TOKEN, DiContainer, GlobalScope } from '@mosetta/di';
import { ProvideDi, ProvideDiScope } from '@mosetta/react/internal';
import { ROUTER_TOKEN } from '@mosetta/runtime/client';
import type { ITelemetryEvent } from '@mosetta/telemetry';
import type { ITelemetryMqlBatchItem, TTelemetryDataset } from '@mosetta/telemetry/query';
import type { IActiveTelemetryAlert, ITelemetryDashboard, ITelemetryDashboardWidget } from '@mosetta/telemetry/management';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const ENDPOINT = '/__mosetta__/telemetry';
const PROJECT: IProjectInfo = {
  ...PREVIEW_PROJECT_INFO,
  may: [{ projectId: 'site', permission: 'content.edit', scopeId: '*' }],
};
const meta = { source: 'raw', from: '2026-12-12T10:00:00Z', to: '2026-12-12T11:00:00Z', warnings: [] } as const;
const COUNT = { key: 'count', label: 'Count', role: 'metric' } as const;
const ROUTE = { key: 'route', label: 'Route', role: 'group' } as const;
const event: ITelemetryEvent = {
  ts: meta.to, projectId: 'site', traceId: '', visitorHash: 'visitor-demo', kind: 'error', level: 'error',
  name: 'client.error', stage: 'client', host: 'preview.mosetta.dev', route: '/pricing', pageId: 'pricing',
  path: '/pricing', tileBrand: '@scope/palette', tileName: 'tile', tileVersion: '1.2.3', tileSide: 'component',
  nodeId: 'pricing-node', statusCode: 500, durationMs: 25, errorFingerprint: 'error-hash', message: 'Test failure',
  attrs: { stack: 'raw stack' }, symbolicated: { status: 'ok', resolvedStack: 'mapped stack' },
};
const eventDataset: TTelemetryDataset = {
  kind: 'events', columns: [ROUTE], rows: [event], hasMore: false, totalEvents: 1, query: '', meta,
};
const kpi: TTelemetryDataset = {
  kind: 'kpi', columns: [COUNT], rows: [{ count: 6, prev: { count: 3 }, delta: { count: 3 }, deltaPct: { count: 100 } }],
  query: '', totalEvents: 6, meta,
};
const table: TTelemetryDataset = {
  kind: 'table', columns: [ROUTE, COUNT], rows: [{ route: '/pricing', count: 6 }, { route: '/', count: 1 }],
  query: '', totalEvents: 6, meta,
};
const timeseries: TTelemetryDataset = {
  kind: 'timeseries', columns: [{ key: '_bucket', label: 'Time', role: 'time' }, COUNT],
  rows: [{ _bucket: meta.from, count: 3 }, { _bucket: meta.to, count: 6 }],
  query: '', totalEvents: 9, meta,
};
const funnel: TTelemetryDataset = {
  kind: 'funnel', columns: [{ key: 'data.variant', label: 'Variant', role: 'group' }, COUNT],
  rows: [
    { step: 1, 'data.variant': 'A', label: 'Page view', count: 6, conversionFromFirstPct: 100, conversionFromPreviousPct: 100 },
    { step: 2, 'data.variant': 'A', label: 'Sign up', count: 3, conversionFromFirstPct: 50, conversionFromPreviousPct: 50 },
  ],
  query: '', totalEvents: 9, meta,
};

let mounted: { host: HTMLDivElement; root: Root } | undefined;

function mount(where: string, project = PROJECT, children?: ReactNode) {
  const di = new DiContainer();
  di.registerValueOfToken(DI_CONTAINER_TOKEN, di);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  mounted = { host, root };
  const place = (href: string): void => {
    const url = new URL(href, window.location.href);
    window.history.replaceState(null, '', url.href);
    root.render(createElement(ProvideDi, { di },
      createElement(ProvideDiScope, { scope: GlobalScope.singleton() },
        createElement(TelemetryWorkbenchContent, {
          project, location: { base: '/workbench', scopeId: 'common' },
          view: WorkbenchAddress.parseWorkbenchPath(url.pathname, '/workbench', url.searchParams),
          search: url.searchParams, children,
        }))));
  };
  const nav = vi.fn((href: string): Promise<boolean> => {
    place(href);
    return Promise.resolve(true);
  });
  const routerSnapshot = { pending: false, href: where };
  di.registerValueOfToken(ROUTER_TOKEN, {
    active: true, navigate: nav, snapshot: () => routerSnapshot, subscribe: () => () => undefined,
  } as never);
  act(() => place(where));
  return { host, nav };
}

afterEach(() => {
  if (mounted) {
    act(() => mounted?.root.unmount());
    mounted.host.remove();
    mounted = undefined;
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const scenario = (handler: (path: string, init?: RequestInit) => Response) => {
  const fetchMock = vi.fn((input: string, init?: RequestInit) => Promise.resolve(handler(input, init)));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};

function bodyText(init?: RequestInit): string {
  if (typeof init?.body !== 'string') throw new Error('Expected a JSON request body');
  return init.body;
}

function answerBatch(init: RequestInit | undefined, make: (query: ITelemetryMqlBatchItem) => TTelemetryDataset): Response {
  expect(init?.method).toBe('POST');
  const body = JSON.parse(bodyText(init)) as { queries: ITelemetryMqlBatchItem[] };
  return Response.json({ results: body.queries.map((query) => ({ id: query.id, dataset: make(query) })) });
}

async function settle(): Promise<void> {
  await act(() => Promise.resolve());
}

const byId = <T extends HTMLElement = HTMLElement>(host: ParentNode, id: string): T => host.querySelector<T>(`[data-test-id="${id}"]`)!;
async function clickElement(node?: HTMLElement | null): Promise<void> {
  await act(async () => {
    node?.click();
    await Promise.resolve();
  });
}

async function click(host: ParentNode, id: string): Promise<void> {
  await clickElement(byId(host, id));
}


describe('Telemetry Workbench', () => {
  it('batches Health and loads the symbolic stack on demand @ui:workbench.telemetry-health.health-batch', async () => {
    const fetchMock = scenario((_url, init) => answerBatch(init, ({ id }) => id === 'summary' ? kpi : id === 'groups' ? table : id === 'errors'
      ? { ...table, rows: [{ error: 'error-hash', errors: 6 }] } : eventDataset));
    const { host } = mount('/workbench/telemetry');
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(`${ENDPOINT}/query`);
    expect(JSON.parse(bodyText(fetchMock.mock.calls[0][1])).queries.map(({ id }: ITelemetryMqlBatchItem) => id))
      .toEqual(['summary', 'groups', 'errors']);
    expect(host.textContent).toContain('+100% vs previous');
    expect(host.querySelector('a[href*="view=explorer"]')).not.toBeNull();

    await click(host, 'telemetry-health-error-expand');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(byId(host, 'telemetry-stack-pre').textContent).toBe('mapped stack');
    expect(byId<HTMLAnchorElement>(host, 'telemetry-open-canvas').getAttribute('href')).toBe('/workbench/pages/pricing?rev=2&node=pricing-node');
  });

  it('renders, sorts, switches and exports an Explorer dataset @ui:workbench.telemetry-explorer.query-dataset', async () => {
    const fetchMock = scenario((path, init) => path.endsWith('/schema')
      ? Response.json({ events: [], groups: [], schemaHash: 'preview' }) : answerBatch(init, () => timeseries));
    const { host } = mount('/workbench/telemetry?view=explorer&viz=table&q=%7C+stats+count+by+time%285m%29');
    await settle();
    expect(byId(host, 'telemetry-dataset-table')).not.toBeNull();
    await clickElement(host.querySelectorAll<HTMLButtonElement>('.tel-workspace__sort')[1]);
    expect(host.querySelector('th[aria-sort="ascending"]')?.textContent).toContain('Count');
    await click(host, 'telemetry-explorer-visualization');
    await clickElement([...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.trim() === 'Chart'));
    expect(byId(host, 'telemetry-dataset-timeseries')).not.toBeNull();
    expect(byId(host, 'telemetry-export-csv')).not.toBeNull();
    expect(byId(host, 'telemetry-export-json')).not.toBeNull();
    expect(datasetCsv([ROUTE, COUNT], [{ route: '=safeCsv', ...kpi.rows[0] }])).toContain('"' + '\'=safeCsv' + '","6","3","3","100"');
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/query'))).toHaveLength(1);
  });

  it('opens a dashboard with six widgets using one batch query @ui:workbench.telemetry-dashboards.widget-batch', async () => {
    const kinds = ['kpi', 'timeseries', 'table', 'funnel', 'kpi', 'table'] as const;
    const widgets: ITelemetryDashboardWidget[] = kinds.map((viz, index) => ({
      id: `widget-${index}`, title: `Widget ${index}`, viz, query: '| stats count',
    }));
    const saved: ITelemetryDashboard = { id: 'my-dashboard', slug: 'dashboard', title: 'Dashboard', description: '', widgets, updatedAtMs: 1 };
    const fixtures = new Map(widgets.map(({ id, viz }) => [id, { kpi, table, timeseries, funnel }[viz]]));
    const fetchMock = scenario((path, init) => path.endsWith('/dashboards')
      ? Response.json({ dashboards: [saved] }) : answerBatch(init, ({ id }) => fixtures.get(id)!));
    const { host } = mount('/workbench/telemetry?view=dashboards');
    await settle();
    const card = byId(host, 'telemetry-dashboard-card');
    await clickElement(card.querySelector('a'));
    expect(byId(host, 'telemetry-dashboard-view')).not.toBeNull();
    expect(host.querySelectorAll('[data-test-id="telemetry-dashboard-widget"]')).toHaveLength(6);
    expect(byId(host, 'telemetry-dataset-kpi')).not.toBeNull();
    expect(byId(host, 'telemetry-dataset-timeseries')).not.toBeNull();
    expect(byId(host, 'telemetry-dataset-table')).not.toBeNull();
    expect(byId(host, 'telemetry-dataset-funnel').textContent).toContain('Variant A');
    expect(byId(host, 'telemetry-dataset-funnel').textContent).toContain('50% of previous step');
    for (const viz of new Set(kinds)) {
      expect(host.querySelector(`[data-widget-view="${viz}"] svg`)).not.toBeNull();
    }
    expect(byId(host, 'telemetry-kpi-comparison').getAttribute('aria-label')).toBe('Previous 3, current 6');
    expect(byId(host, 'telemetry-table-magnitude').lastElementChild?.getAttribute('width')).toBe('100');
    const requests = fetchMock.mock.calls.filter(([path]) => path.endsWith('/query'));
    expect(requests).toHaveLength(1);
    const queries = (JSON.parse(bodyText(requests[0][1])) as { queries: ITelemetryMqlBatchItem[] }).queries;
    expect(queries.map(({ id }) => id)).toEqual(widgets.map(({ id }) => id));
    expect(new Set(queries.map(({ from, to }) => [from, to].join('/'))).size).toBe(1);
  });

  it('shows contextual alerts, refreshes after mute, and stays quiet without capability @ui:workbench.telemetry-alert-badges.active-and-muted', async () => {
    const rule = {
      id: 'alert-id', name: 'Block errors', enabled: true, severity: 'critical', query: '| stats count',
      metric: 'count', threshold: 5, operator: '>=', window: '1h', targetKind: 'tile', targetRef: '', mutedUntilMs: null,
    } as const;
    const alert: IActiveTelemetryAlert = {
      id: 'alert-instance', rule, value: 6, nodeId: event.nodeId, pageId: event.pageId,
      route: event.route, tileBrand: event.tileBrand, tileVersion: event.tileVersion,
      query: rule.query, href: '/workbench/telemetry?view=explorer', delta: null, deltaPct: null,
    };
    let muted = false;
    const fetchMock = scenario((path, init) => {
      if (path.endsWith('/alerts/active')) return Response.json({ alerts: muted ? [] : [alert] });
      expect(init?.method).toBe('PATCH');
      expect(JSON.parse(bodyText(init)).mutedUntilMs).toBeGreaterThan(Date.now());
      muted = true;
      return Response.json(rule);
    });
    const children = [
      createElement(TelemetryAlertBadge, { key: 'page', testId: 'page', target: { page: event.pageId, pattern: event.route } }),
      createElement(TelemetryAlertBadge, { key: 'node', testId: 'node', target: { nodeId: event.nodeId, page: event.pageId } }),
      createElement(TelemetryAlertBadge, { key: 'palette', testId: 'palette', target: { palette: event.tileBrand, version: event.tileVersion } }),
    ];
    const { host } = mount('/workbench', PROJECT, children);
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(byId(host, 'telemetry-alert-banner').textContent).toContain('Block errors');
    expect(byId(host, 'page')).not.toBeNull();
    expect(byId(host, 'node')).not.toBeNull();
    expect(byId(host, 'palette')).not.toBeNull();
    await click(host, 'telemetry-alert-banner-mute');
    expect(byId(host, 'telemetry-alert-banner')).toBeNull();
    expect(byId(host, 'node')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    act(() => mounted?.root.unmount());
    mounted?.host.remove();
    const stub = scenario(() => {
      throw new Error('unavailable host must not receive telemetry requests');
    });
    const unavailable = mount('/workbench', { ...PROJECT, capabilities: {} }, children);
    await settle();
    expect(stub).not.toHaveBeenCalled();
    expect(byId(unavailable.host, 'telemetry-alert-banner')).toBeNull();
  });

  it('previews and saves an Explorer rule @ui:workbench.telemetry-alerts.rules-and-preview', async () => {
    const saved: Record<string, unknown>[] = [];
    scenario((path, init) => {
      if (path.endsWith('/query')) return answerBatch(init, () => kpi);
      if (path.endsWith('/alerts/active')) return Response.json({ alerts: [] });
      if (init?.method !== 'POST') return Response.json({ alerts: saved });
      const rule = { ...JSON.parse(bodyText(init)), id: 'saved' };
      saved.push(rule);
      return Response.json(rule, { status: 201 });
    });
    const { host } = mount('/workbench/telemetry?view=alerts&alert=new&q=%7C+stats+count');
    await settle();
    expect(byId<HTMLInputElement>(host, 'telemetry-alert-query').value).toBe('| stats count');
    await click(host, 'telemetry-alert-preview');
    expect(byId(host, 'telemetry-alert-preview-result').textContent).toContain('Would trigger on 1');
    const input = byId<HTMLInputElement>(host, 'telemetry-alert-name');
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, 'Review failures');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(host, 'telemetry-alert-save');
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ name: 'Review failures', metric: 'count', query: '| stats count' });
    expect(byId(host, 'telemetry-alert-rule').textContent).toContain('Review failures');
  });
});
