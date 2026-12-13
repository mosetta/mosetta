// @vitest-environment jsdom
import { WorkbenchAddress } from '../tiles/workbench/workbenchAddress';
import { Sidebar } from '../tiles/workbench/workbenchNav';
import { PREVIEW_PROJECT_INFO, ProjectInfoStore, useProjectInfo, type IProjectInfo } from '../tiles/workbench/projectInfo';
import { TelemetryWorkbenchContent } from '../tiles/telemetryWorkspace/telemetryWorkbenchContent';
import { TelemetryAlertBadge } from '../tiles/telemetryWorkspace/activeTelemetryAlerts';
import { DI_CONTAINER_TOKEN, DiContainer, GlobalScope } from '@mosetta/di';
import { ProvideDi, ProvideDiScope } from '@mosetta/react/internal';
import { PAGE_MANAGER_TOKEN, ROUTER_TOKEN } from '@mosetta/runtime/client';
import type { ITelemetryEvent } from '@mosetta/telemetry';
import type { IActiveTelemetryAlert } from '@mosetta/telemetry/management';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const PROJECT: IProjectInfo = {
  ...PREVIEW_PROJECT_INFO,
  pages: [...PREVIEW_PROJECT_INFO.pages, { pattern: '/workbench/telemetry', name: 'workbenchTelemetry', rev: 1 }],
  may: [{ projectId: 'site', permission: 'content.edit', scopeId: '*' }],
};
const meta = { source: 'raw', from: '2026-12-12T10:00:00Z', to: '2026-12-12T11:00:00Z', warnings: [] } as const;
const event: ITelemetryEvent = {
  ts: meta.to, projectId: 'site', traceId: '', visitorHash: 'visitor-demo', kind: 'error', level: 'error',
  name: 'client.error', stage: 'client', host: 'preview.mosetta.dev', route: '/pricing', pageId: 'pricing',
  path: '/pricing', tileBrand: '@scope/palette', tileName: 'tile', tileVersion: '1.2.3', tileSide: 'component',
  nodeId: 'pricing-node', statusCode: 500, durationMs: 25, errorFingerprint: 'error-hash', message: 'Test failure',
  attrs: { stack: 'raw stack' }, symbolicated: { status: 'ok', resolvedStack: 'mapped stack' },
};
let mounted: { host: HTMLDivElement; root: Root } | undefined;

function mount(where: string, project = PROJECT, children?: ReactNode) {
  const base = WorkbenchAddress.basePathOf(where, where);
  const di = new DiContainer();
  di.registerValueOfToken(DI_CONTAINER_TOKEN, di);
  const currentPage = { route: { path: where, search: '?scope=common', pattern: '/workbench/{...rest}' } };
  di.registerValueOfToken(PAGE_MANAGER_TOKEN, { getCurrentPage: () => currentPage, subscribe: () => () => undefined } as never);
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
          project, location: { base, scopeId: 'common' },
          view: WorkbenchAddress.parseWorkbenchPath(url.pathname, base, url.searchParams),
          children,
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
  ProjectInfoStore.reset();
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


describe('Workbench alert badges', () => {
  it('updates the sidebar after managed pages appear and respects the shell base and disconnected palettes', async () => {
    function TestSidebar() {
      const project = useProjectInfo();
      return createElement(Sidebar, {
        base: '/admin/workbench', project, view: { view: 'home' }, recent: [], compact: true, pinned: false, assistant: false,
        onPinned: vi.fn(), onCompact: vi.fn(),
      });
    }

    const updates = [
      { ...PROJECT, pages: [] },
      { ...PROJECT, pages: [{ name: 'workbenchTelemetry', pattern: '/admin/workbench/telemetry', rev: 1 }] },
      { ...PROJECT, disabledDistributions: ['@mosetta/telemetry-app'], pages: [{ name: 'workbenchTelemetry', pattern: '/admin/workbench/telemetry', rev: 1 }] },
    ];
    const fetchMock = scenario(() => Response.json(updates.shift()));
    const { host, nav } = mount('/admin/workbench/telemetry', PREVIEW_PROJECT_INFO, createElement(TestSidebar));
    await settle();
    expect(byId(host, 'workbench-nav-telemetry')).toBeNull();
    act(() => ProjectInfoStore.pagesChanged());
    await settle();
    expect(byId(host, 'workbench-nav-telemetry').getAttribute('href')).toBe('/admin/workbench/telemetry');
    await click(host, 'workbench-nav-telemetry');
    expect(nav).toHaveBeenCalledWith(expect.stringContaining('/admin/workbench/telemetry'), expect.any(Object));
    act(() => ProjectInfoStore.pagesChanged());
    await settle();
    expect(byId(host, 'workbench-nav-telemetry')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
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
});
