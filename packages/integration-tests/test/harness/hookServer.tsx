// Server-environment scenario: with EXECUTION_ENV_TOKEN = 'server' the hook must render
// synchronous per-hook stubs (query → loading, manual → idle) and NEVER touch the transport. Rendered
// to a string by the runtime-specific renderer the test injects (react-dom/server / preact-render-to-string).
import { nodeStatesOf, ProvideNode } from '@mosetta/react/internal';
import type { INodePointer } from '@mosetta/react/internal';
import { formatTileId } from '@mosetta/core/internal';
import { ProvideDi } from '@mosetta/react/internal';
import { useServerAction } from '@mosetta/react/server-action';
import { DiContainer } from '@mosetta/di';
import {
  EServerActionStart,
  SERVER_ACTION_EXECUTOR_TOKEN,
  ServerActionToken,
} from '@mosetta/server-action/core';
import { SERVER_DATA_MANAGER, ServerDataManager } from '@mosetta/server-action/client';
import { EXECUTION_ENV_TOKEN, SSR_ACTION_RECORDER_TOKEN } from '@mosetta/server-action/internal';
import type { ReactElement } from 'react';

const queryToken = new ServerActionToken<{ q: string }, { a: string }>({ actionName: 'q', serverModuleName: 'srv' });
const mutationToken = new ServerActionToken<{ v: number }, { ok: boolean }>({ actionName: 'm', serverModuleName: 'srv' });

// structural parameter instead of ServerData<unknown, unknown> — see the note in hookHarness.tsx
const stateOf = (d: { isIdle(): boolean; isLoading(): boolean; isSuccess(): boolean }) => d.isIdle() ? 'idle' : d.isLoading() ? 'loading' : d.isSuccess() ? 'success' : 'error';

function Probe() {
  const query = useServerAction({ token: queryToken, input: { q: 'x' } });
  // suspense MUST be ignored on the server (throwing a resolved waiter would loop an async renderer)
  const suspended = useServerAction({ token: queryToken, input: { q: 'sus' }, suspense: true });
  const mutation = useServerAction({ token: mutationToken, start: EServerActionStart.START_MANUAL });
  return (
    <div>
      <span id="query">{stateOf(query)}</span>
      <span id="suspended">{stateOf(suspended)}</span>
      <span id="mutation">{stateOf(mutation)}</span>
    </div>
  );
}

/** returns the transport call count (must be 0) alongside the markup */
export function buildServerScenario(): { element: ReactElement; transportCalls: () => number } {
  let calls = 0;
  const di = new DiContainer();
  di.registerServices(ServerDataManager);
  di.registerValueOfToken(SERVER_ACTION_EXECUTOR_TOKEN, {
    executeServerAction: () => {
      calls += 1;
      return new Promise(() => {});
    },
  });
  di.registerValueOfToken(EXECUTION_ENV_TOKEN, 'server');
  // no render channel → no recorder: a CHANNEL-LESS server render keeps the v1 stubs
  di.registerValueOfToken(SSR_ACTION_RECORDER_TOKEN, null);
  void di.getByToken(SERVER_DATA_MANAGER);

  const reference = formatTileId({ pkg: 'ed', version: '0.0.1', tile: 'ui', facet: 'component' });
  const NODE: INodePointer = { id: 'test-node' };
  nodeStatesOf(di).set('test-node', {
    node: { id: 'test-node', reference, children: [] },
    ssrRendered: false,
    children: [],
  });
  const element = (
    <ProvideDi di={di}>
      <ProvideNode value={NODE}>
        <Probe />
      </ProvideNode>
    </ProvideDi>
  );
  return { element, transportCalls: () => calls };
}
