// @vitest-environment jsdom
import { act, createElement, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IPageDoc } from '@mosetta/content';
import { DI_CONTAINER_TOKEN, DiContainer, GlobalScope } from '@mosetta/di';
import { nodeStatesOf, ProvideDi, ProvideDiScope, ProvideNode } from '@mosetta/react/internal';
import { PAGE_MANAGER_TOKEN, ROUTER_TOKEN } from '@mosetta/runtime/client';
import { EmbeddedEditor, EmbeddedEditorRuntime } from '../src/embedded/embeddedEditor';
import hostFallbackTile from '../tiles/hostFallback/hostFallback.component';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

interface IMountedHarness {
  readonly container: HTMLDivElement;
  readonly root: Root;
  readonly navigate: ReturnType<typeof vi.fn>;
  unmount: () => Promise<void>;
}

const activeHarnesses: IMountedHarness[] = [];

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
    id: 'editor',
    reference: 'test@1.0.0/root',
    children: [],
    route: {
      path: window.location.pathname,
      pattern: '/',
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

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const harness = activeHarnesses.pop();
    if (harness) await harness.unmount();
  }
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
});
