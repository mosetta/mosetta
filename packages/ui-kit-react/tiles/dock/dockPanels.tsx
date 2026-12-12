// React components rendered inside dockview slots (panel content, empty watermark, tab-row
// corner actions) plus the shared scoped DI binding hook.
import { useDi, useSettings } from '@mosetta/react';
import { BlueprintNodeRenderer, ProvideDiScope, useChildEntries, useDiScope } from '@mosetta/react/internal';
import { BlockScope, DI_CONTAINER_TOKEN, SingleDiToken } from '@mosetta/di';
import { DOCK_TAB_ROW_TOKEN, DOCK_TAB_TOKEN } from '@mosetta/ui';
import type { IDockviewHeaderActionsProps, IDockviewPanelProps, IWatermarkPanelProps } from 'dockview-react';
import { ReactElement, ReactNode, useEffect, useState } from 'react';
import type { IDockSettings } from './dockCommon';
import { DockArrangementCodec } from './dockCodec';
import type { IPanelParams } from './dockGeometry';
import { PanelTabHandle, TabRowHandle } from './dockHandles';
import { DefaultDockLayout } from './dockLayoutController';

/** Registers an optional handle into a child BlockScope born during render and disposed on unmount. */
function useScopedDockHandle<T>(
  token: SingleDiToken<T>,
  createHandle: (manager: DefaultDockLayout) => T,
): BlockScope {
  const di = useDi(DI_CONTAINER_TOKEN);
  const parentScope = useDiScope();
  const [scope] = useState(() => {
    const childScope = new BlockScope(parentScope);
    di.registerScope(childScope);
    const manager = DefaultDockLayout.fromContainer(di);
    if (manager) di.registerValueOfToken(token, createHandle(manager), childScope);
    return childScope;
  });
  useEffect(() => () => di.disposeScope(scope), [di, scope]);
  return scope;
}

/** Resolves what fills a panel: a synthesized component reference or an authored dock child subtree. */
function usePanelContent(panelId: string, params: IPanelParams): ReactNode {
  const entries = useChildEntries();
  const { panels } = useSettings<IDockSettings>();
  if (params.reference) {
    return (
      <BlueprintNodeRenderer moduleTreeNode={{
        id: `dock-${panelId}`,
        reference: params.reference,
        children: [],
        ...(params.settings ? { settings: params.settings } : {}),
      }}
                             inheritedSsr={false} />
    );
  }
  const childId = params.child ?? panels.find((panel) => panel.id === panelId)?.child;
  return entries.find((entry) => DockArrangementCodec.localIdOf(entry.node.id) === childId)?.child ?? null;
}

/** Renders one dock panel's content wrapped in its own DI scope carrying its DockTab handle. */
export function PanelContent({ params, api }: IDockviewPanelProps<IPanelParams>): ReactElement {
  const content = usePanelContent(api.id, params);
  const scope = useScopedDockHandle(DOCK_TAB_TOKEN, (manager) => new PanelTabHandle(api, manager));
  return (
    <ProvideDiScope scope={scope}>
      <div className="dock-panel-body">{content}</div>
    </ProvideDiScope>
  );
}

/** Watermark displayed by dockview when the last tab closes so the empty child stays clickable. */
export function EmptyWatermark(_props: IWatermarkPanelProps): ReactElement {
  const entries = useChildEntries();
  const { emptyChild } = useSettings<IDockSettings>();
  const content = entries.find(
    (entry) => DockArrangementCodec.localIdOf(entry.node.id) === emptyChild,
  )?.child ?? null;
  return (
    <div className="dock-empty"
         data-test-id="dock-empty">
      {content}
    </div>
  );
}

/** Right-corner tab-row actions control, carrying a scoped DockTabRow for its own group. */
export function TabRowActions({ group }: IDockviewHeaderActionsProps): ReactElement {
  const entries = useChildEntries();
  const { tabActionsChild } = useSettings<IDockSettings>();
  const scope = useScopedDockHandle(DOCK_TAB_ROW_TOKEN, (manager) => new TabRowHandle(manager, group.id));
  const content = entries.find(
    (entry) => DockArrangementCodec.localIdOf(entry.node.id) === tabActionsChild,
  )?.child ?? null;
  return (
    <ProvideDiScope scope={scope}>
      <div className="dock-tab-actions">{content}</div>
    </ProvideDiScope>
  );
}
