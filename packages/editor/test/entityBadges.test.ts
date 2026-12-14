// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DI_CONTAINER_TOKEN, DiContainer } from '@mosetta/di';
import { ProvideDi } from '@mosetta/react/internal';
import { Link, useExtensionContext } from '@mosetta/react';
import { DefaultPageManager, EXTENSION_POINT_CLIENT_TOKEN, PAGE_MANAGER_TOKEN, ROUTER_TOKEN, TILES_HOLDER_TOKEN } from '@mosetta/runtime/client';
import { EXECUTION_ENV_TOKEN } from '@mosetta/server-action/internal';
import { EntityBadgesProvider } from '../tiles/workbench/entityBadgesProvider';
import { EntityBadge } from '../tiles/workbench/entityBadge';
import { announceExtensionChange } from '../tiles/workbench/extensionChanges';
import { Sidebar } from '../tiles/workbench/workbenchNav';
import { PREVIEW_PROJECT_INFO } from '../tiles/workbench/projectInfo';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

function harness() {
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const di = new DiContainer();
  di.registerValueOfToken(DI_CONTAINER_TOKEN, di);
  di.registerValueOfToken(EXECUTION_ENV_TOKEN, 'browser');
  const snapshot = { href: '/workbench/pages', pending: false };
  const navigate = vi.fn(() => Promise.resolve(true));
  di.registerValueOfToken(ROUTER_TOKEN, {
    active: true, navigate, snapshot: () => snapshot, subscribe: () => () => undefined,
  } as never);
  return { host, di, navigate };
}

afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe('Workbench extensions', () => {
  it('@ui:workbench.entity-badges.batch batches rows and blocks, isolates malformed replies and removes disabled badges', async () => {
    const { host, di, navigate } = harness();
    const entities = [
      ...Array.from({ length: 50 }, (_, index) => ({ kind: 'page', id: 'page' + index, pattern: '/p/' + index } as const)),
      { kind: 'block', id: 'block1', page: 'page1', pattern: '/p/1' },
      { kind: 'palette', id: '@example/site', version: '1.0.0' },
    ] as const;
    const calls: unknown[] = [];
    const results = [
      { palette: '@example/bad', action: 'query', ok: false },
      { palette: '@example/quality', action: 'query', ok: true, data: [
        { entityId: 'page1', label: 'Blocked', tone: 'warn', href: '//example.com/' },
        { entityId: 'page2', label: 'Blocked', href: '/\\example.com/' },
        { entityId: 'page3', label: 'Blocked', href: 'javascript:alert(1)' },
        { entityId: 'page4', label: {}, tone: 'danger' },
        { entityId: 'page1', label: '3 issues', tone: 'warn', href: '/workbench/quality' },
        { entityId: 'block1', label: 'Failed', tone: 'danger' },
        { entityId: '@example/site', label: 'Passed', tone: 'ok' },
      ] },
    ];
    di.registerValueOfToken(EXTENSION_POINT_CLIENT_TOKEN, {
      query({ point, input }) {
        calls.push({ point, input });
        return Promise.resolve({ ok: true, status: 200, body: { point, results: calls.length === 1 ? results : [] } });
      },
    });
    const children = [...entities, entities[50]].map((target, index) => createElement(EntityBadge, { key: index, target, testId: target.id }));
    await act(async () => {
      root?.render(createElement(ProvideDi, { di }, createElement(EntityBadgesProvider, { children })));
      await Promise.resolve();
    });
    expect(calls).toEqual([{ point: 'mosetta.entity-badges', input: { entities } }]);
    expect(host.querySelectorAll('[data-test-id="block1"]')).toHaveLength(2);
    expect(host.querySelector('[data-tone="ok"]')?.textContent).toBe('Passed');
    expect(host.querySelector('a')?.textContent).toBe('3 issues');
    expect(host.textContent).not.toContain('Blocked');
    act(() => host.querySelector('a')?.click());
    expect(navigate).toHaveBeenCalledWith(expect.stringContaining('/workbench/quality'), expect.any(Object));
    await act(async () => {
      announceExtensionChange({ palette: '@example/quality', name: 'mosetta.entity-badges', kind: 'point', enabled: false });
      await Promise.resolve();
    });
    expect(calls).toHaveLength(2);
    expect(host.childElementCount).toBe(0);
  });

  it.each(['slot', 'palette'] as const)('removes mounted links immediately when a %s is disabled', (kind) => {
    const { host, di } = harness();
    function GuestLink() {
      const context = useExtensionContext<{ base: string; scopeId: string }>();
      return createElement(Link, { href: `${context?.base}/quality?scope=${context?.scopeId}` }, 'Quality');
    }
    const reference = '@example/review@1.0.0/quality/component';
    const page = {
      id: 'root', pattern: '/admin/workbench', reference: '@example/editor@1.0.0/page/component', children: [],
      route: { search: '?scope=blog' },
      extensions: { 'workbench.sidebar.links': [{ reference, palette: '@example/review', order: 0 }] },
    };
    const manager = new DefaultPageManager(page as never);
    di.registerValueOfToken(PAGE_MANAGER_TOKEN, manager);
    di.registerValueOfToken(TILES_HOLDER_TOKEN, {
      getModule: () => ({ reference, module: { Component: GuestLink, defaultSettings: () => ({}) } }),
    });
    const sidebar = createElement(Sidebar, {
      base: '/admin/workbench', project: PREVIEW_PROJECT_INFO, view: { view: 'home' }, recent: [], compact: true, pinned: false, assistant: false,
      onPinned: vi.fn(), onCompact: vi.fn(),
    });
    act(() => root?.render(createElement(ProvideDi, { di }, createElement(EntityBadgesProvider, { children: sidebar }))));
    expect(host.querySelector('[data-mosetta-extension-slot] a')?.getAttribute('href')).toBe('/admin/workbench/quality?scope=blog');
    act(() => announceExtensionChange({ kind, palette: '@example/review', name: 'workbench.sidebar.links', enabled: false }));
    expect(host.querySelector('[data-mosetta-extension-slot]')).toBeNull();
    expect(host.querySelector('[data-test-id="workbench-nav-home"]')).not.toBeNull();
  });
});
