// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import type { ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { DiContainer, DI_CONTAINER_TOKEN } from '@mosetta/di';
import { nodeStatesOf, ProvideDi, ProvideNode } from '@mosetta/react';
import { DefaultPageManager, PAGE_MANAGER_TOKEN } from '@mosetta/runtime/client';
import { useServerAction } from '@mosetta/react/server-action';
import {
  CLIENT_SERIALIZER_TOKEN,
  EXECUTION_ENV_TOKEN,
  JsonClientSerializer,
  SERVER_ACTION_EXECUTOR_TOKEN,
  ServerActionExecutor,
} from '@mosetta/server-action/core';
import type { IExecuteServerActionOptions, IServerActionResult } from '@mosetta/server-action/core';
import {
  SERVER_DATA_MANAGER,
  ServerDataManager,
  SSR_ACTION_RECORDER_TOKEN,
} from '@mosetta/server-action/client';
import { listPagesToken } from '../tiles/content/contentCommon';
import { readHomeMemoryToken } from '../tiles/memory/memoryCommon';
import { useHeldRolePalettes, useRolePalettesState } from '../tiles/workbench/paletteRoles';
import { useWorkbenchNavigation } from '../tiles/workbench/workbenchNavigation';
import type { IWorkbenchNavigation } from '../tiles/workbench/workbenchNavigation';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  vi.restoreAllMocks();
});

class RecordingExecutor extends ServerActionExecutor {
  readonly calls: { readonly actionName: string; readonly input: unknown; readonly origin: string | undefined }[] = [];

  executeServerAction = <TOutput>(options: IExecuteServerActionOptions): Promise<IServerActionResult<TOutput>> => {
    this.calls.push({
      actionName: options.request.actionName,
      input: options.request.input,
      origin: options.request.origin,
    });
    if (options.request.actionName === 'paletteRoles') {
      return Promise.resolve({ requestHash: options.requestHash, output: { ok: true, palettes: [] } as TOutput });
    }
    if (options.request.actionName === 'listPages') {
      return Promise.resolve({ requestHash: options.requestHash, output: { ok: true, pages: [] } as TOutput });
    }
    if (options.request.actionName === 'readHomeMemory') {
      return Promise.resolve({ requestHash: options.requestHash, output: { notes: null, resources: [], entries: [] } as TOutput });
    }
    return Promise.resolve({ requestHash: options.requestHash, output: {} as TOutput });
  };
}

function makeDi(executor: RecordingExecutor): DiContainer {
  const di = new DiContainer();
  di.registerValueOfToken(DI_CONTAINER_TOKEN, di);
  di.registerValueOfToken(EXECUTION_ENV_TOKEN, 'browser');
  di.registerValueOfToken(SSR_ACTION_RECORDER_TOKEN, null);
  di.registerValueOfToken(CLIENT_SERIALIZER_TOKEN, new JsonClientSerializer());
  di.registerValueOfToken(SERVER_ACTION_EXECUTOR_TOKEN, executor);
  di.registerServices(ServerDataManager);
  const pages = new DefaultPageManager({ id: 'workbench', reference: '@mosetta/app@0.0.1/main', origin: 'page=workbench', children: [] } as never);
  di.registerValueOfToken(PAGE_MANAGER_TOKEN, pages);
  return di;
}

function NodeHost({ di, nodeId, children }: { readonly di: DiContainer; readonly nodeId: string; readonly children: ReactElement }): ReactElement {
  nodeStatesOf(di).set(nodeId, {
    node: { id: nodeId, reference: `@mosetta/editor@0.0.100/${nodeId}`, children: [] },
    ssrRendered: false,
    children: [],
  });
  return createElement(ProvideNode, { value: { id: nodeId } }, children);
}

describe('Workbench Home action deduplication and deferred hover prefetch', () => {
  it('deduplicates paletteRoles, listPages, and readHomeMemory across distinct nodes with zero block origin header', async () => {
    const executor = new RecordingExecutor();
    const di = makeDi(executor);

    function ShellProbe(): ReactElement {
      useRolePalettesState({ described: true, capabilities: {}, disabledDistributions: [] });
      useServerAction({ token: listPagesToken, input: { kind: 'pages' }, scope: 'page' });
      return createElement('div');
    }

    function HomeProbe(): ReactElement {
      useHeldRolePalettes([], []);
      useServerAction({ token: listPagesToken, input: { kind: 'pages' }, scope: 'page' });
      useServerAction({ token: listPagesToken, input: { kind: 'prefabs' }, scope: 'page' });
      useServerAction({ token: readHomeMemoryToken, input: { journalLimit: 8 }, scope: 'page' });
      return createElement('div');
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        createElement(
          ProvideDi,
          { di },
          createElement('div', null, [
            createElement(NodeHost, { key: 'shell', di, nodeId: 'platform-workbench', children: createElement(ShellProbe) }),
            createElement(NodeHost, { key: 'home', di, nodeId: 'workbench-home', children: createElement(HomeProbe) }),
          ]),
        ),
      );
      await Promise.resolve();
    });

    const byAction = executor.calls.reduce<Record<string, number>>((acc, c) => {
      const k = c.actionName === 'listPages' ? `listPages(${(c.input as { kind?: string })?.kind})` : c.actionName;
      acc[k] = (acc[k] ?? 0) + 1;
      return acc;
    }, {});

    expect(byAction).toEqual({
      paletteRoles: 1,
      'listPages(pages)': 1,
      'listPages(prefabs)': 1,
      readHomeMemory: 1,
    });
    expect(executor.calls.every((c) => c.origin === undefined)).toBe(true);
    expect(di.getByToken(SERVER_DATA_MANAGER).hasInflight()).toBe(false);
  });

  it('defers ?__mosetta_doc=1 hover prefetch while initial loading or in-flight actions are busy', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ id: 'list' }), { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    let captured: IWorkbenchNavigation | null = null;
    let busy = true;

    function NavProbe({ prefetchReady }: { readonly prefetchReady: boolean }): ReactElement {
      captured = useWorkbenchNavigation({
        route: { pattern: '/workbench/{...rest}', path: '/workbench', params: {}, search: {} },
        view: { view: 'home' },
        router: {
          active: true,
          snapshot: () => ({ pending: false, href: '/workbench' }),
          subscribe: () => () => undefined,
          navigate: () => Promise.resolve(true),
          back: () => undefined,
        },
        prefetchReady,
        isBusy: () => busy,
      });
      return createElement('div');
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(createElement(NavProbe, { prefetchReady: false }));
    });
    captured!.prefetch('/workbench/pages', { view: 'list', kind: 'pages' });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Even when prefetchReady flips true, active in-flight actions still defer prefetch
    act(() => {
      root!.render(createElement(NavProbe, { prefetchReady: true }));
    });
    captured!.prefetch('/workbench/pages', { view: 'list', kind: 'pages' });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Once primary screen settles, hover prefetch fires cleanly
    busy = false;
    captured!.prefetch('/workbench/pages', { view: 'list', kind: 'pages' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const firstArg = fetchSpy.mock.calls[0]?.[0];
    const requestedUrl = typeof firstArg === 'string' ? firstArg : firstArg instanceof URL ? firstArg.href : firstArg?.url ?? '';
    expect(requestedUrl).toContain('__mosetta_doc=1');
  });
});
