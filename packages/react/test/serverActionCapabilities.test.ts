// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import type { ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { DiContainer, DI_CONTAINER_TOKEN } from '@mosetta/di';
import { DefaultPageManager, PAGE_MANAGER_TOKEN } from '@mosetta/runtime/client';
import {
  CLIENT_SERIALIZER_TOKEN,
  JsonClientSerializer,
  SERVER_ACTION_EXECUTOR_TOKEN,
  ServerActionExecutor,
  ServerActionToken,
} from '@mosetta/server-action/core';
import type { IExecuteServerActionOptions, IServerActionResult } from '@mosetta/server-action/core';
import { ServerDataManager } from '@mosetta/server-action/client';
import { EXECUTION_ENV_TOKEN, SSR_ACTION_RECORDER_TOKEN } from '@mosetta/server-action/internal';
import { nodeStatesOf, ProvideDi, ProvideNode } from '../src/internal';
import { useServerAction, useServerActionCall } from '../src/serverAction';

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
  readonly calls: { readonly actionName: string; readonly origin: string | null | undefined }[] = [];

  executeServerAction = <TOutput>(options: IExecuteServerActionOptions): Promise<IServerActionResult<TOutput>> => {
    this.calls.push({ actionName: options.request.actionName, origin: options.request.origin });
    return Promise.resolve({ requestHash: options.requestHash, output: { ok: true } as TOutput });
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
  const pages = new DefaultPageManager({ id: 'home', reference: '@acme/app@1.0.0/main', origin: 'page=home', children: [] } as never);
  di.registerValueOfToken(PAGE_MANAGER_TOKEN, pages);
  return di;
}

function NodeHost({ di, nodeId, children }: { readonly di: DiContainer; readonly nodeId: string; readonly children: ReactElement }): ReactElement {
  nodeStatesOf(di).set(nodeId, {
    node: { id: nodeId, reference: `@acme/app@1.0.0/${nodeId}`, children: [] },
    ssrRendered: false,
    children: [],
  });
  return createElement(ProvideNode, { value: { id: nodeId } }, children);
}

describe('useServerAction automatic deduplication vs blockContext', () => {
  it('deduplicates page-level queries across blocks without sending origin, and scopes blockContext tokens per block with origin', async () => {
    const pageToken = new ServerActionToken<{}, { ok: boolean }>({ actionName: 'siteStats', serverModuleName: 'stats' });
    const blockToken = new ServerActionToken<{}, { ok: boolean }>({ actionName: 'formSlots', serverModuleName: 'stats', blockContext: true });
    const pageCallToken = new ServerActionToken<{}, { ok: boolean }>({ actionName: 'ping', serverModuleName: 'stats' });
    const blockCallToken = new ServerActionToken<{}, { ok: boolean }>({ actionName: 'submitForm', serverModuleName: 'stats', blockContext: true });

    const executor = new RecordingExecutor();
    const di = makeDi(executor);
    let callPage!: (input: {}) => Promise<{ ok: boolean }>;
    let callBlock!: (input: {}) => Promise<{ ok: boolean }>;

    function Probe({ captureCalls = false }: { readonly captureCalls?: boolean }): ReactElement {
      useServerAction({ token: pageToken, input: {} });
      useServerAction({ token: blockToken, input: {} });
      const ping = useServerActionCall(pageCallToken);
      const submit = useServerActionCall(blockCallToken);
      if (captureCalls) {
        callPage = ping;
        callBlock = submit;
      }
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
            createElement(NodeHost, { key: 'a', di, nodeId: 'cardA', children: createElement(Probe, { captureCalls: true }) }),
            createElement(NodeHost, { key: 'b', di, nodeId: 'cardB', children: createElement(Probe) }),
          ]),
        ),
      );
      await Promise.resolve();
    });

    // siteStats (no blockContext) deduplicated to 1 call across cardA & cardB with no origin
    const siteStatsCalls = executor.calls.filter((c) => c.actionName === 'siteStats');
    expect(siteStatsCalls).toEqual([{ actionName: 'siteStats', origin: undefined }]);

    // formSlots (blockContext: true) fires once per block with its own block origin
    const formSlotsCalls = executor.calls.filter((c) => c.actionName === 'formSlots');
    expect(formSlotsCalls).toEqual([
      { actionName: 'formSlots', origin: 'page=home&node=cardA' },
      { actionName: 'formSlots', origin: 'page=home&node=cardB' },
    ]);

    // Imperative calls follow the exact same rule
    await act(async () => {
      await callPage({});
      await callBlock({});
    });
    expect(executor.calls.find((c) => c.actionName === 'ping')?.origin).toBeUndefined();
    expect(executor.calls.find((c) => c.actionName === 'submitForm')?.origin).toBe('page=home&node=cardA');
  });
});
