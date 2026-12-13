import { useEffect, useState, type ReactElement, type ReactNode } from 'react';
import { BlockScope, DI_CONTAINER_TOKEN } from '@mosetta/di';
import { useDi, useIsPreviewMode } from '@mosetta/react';
import { BlueprintNodeRenderer, ProvideDiScope, useChildEntries, useDiScope } from '@mosetta/react/internal';
import { ensureQueryParams } from '@mosetta/runtime/dom';
import { DOCK_TAB_ROW_TOKEN, DOCK_TAB_TOKEN, type DockTab, type DockTabRow } from './dockLayout';

/** Pair rendered dock children with the identifiers used by the layout. */
export function useDockChildren(): Array<{ id: string; reference: string; child: ReactNode }> {
  return useChildEntries().map(({ node, child }) => ({ id: node.id, reference: node.reference, child }));
}

/** Defer URL access until the dock is mounted. Preview URLs must never be mutated. */
export function useDockQuery(): () => ReturnType<typeof ensureQueryParams> | null {
  const di = useDi(DI_CONTAINER_TOKEN);
  const preview = useIsPreviewMode();
  return () => preview ? null : ensureQueryParams(di);
}

/** A dynamically opened tab has no authored child and cannot inherit SSR state. */
export function DockComponent({ panelId, reference, settings }: {
  panelId: string;
  reference: string;
  settings?: Record<string, unknown>;
}): ReactElement {
  return (
    <BlueprintNodeRenderer moduleTreeNode={{ id: `dock-${panelId}`, reference, children: [], settings }}
                           inheritedSsr={false} />
  );
}

/** Tab handles belong to the panel or header subtree, never to the page container. */
export function DockScope({ tab, row, children }: {
  tab?: DockTab | null;
  row?: DockTabRow | null;
  children: ReactNode;
}): ReactElement {
  const di = useDi(DI_CONTAINER_TOKEN);
  const parent = useDiScope();
  const [scope] = useState(() => {
    const child = new BlockScope(parent);
    di.registerScope(child);
    if (tab) di.registerValueOfToken(DOCK_TAB_TOKEN, tab, child);
    if (row) di.registerValueOfToken(DOCK_TAB_ROW_TOKEN, row, child);
    return child;
  });
  useEffect(() => () => di.disposeScope(scope), [di, scope]);
  return <ProvideDiScope scope={scope}>{children}</ProvideDiScope>;
}
