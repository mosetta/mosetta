/**
 * @ui-surface workbench.editor — Split canvas and tree editor view inside Workbench
 * @ui-case workbench.editor.tree-resize — Tree column resizes from its drag handle and preserves per-document width in the URL
 */
// The EDITOR page of the workbench: a row of tabs in a browser's manner over the
// tree and the canvas — one page under `/workbench/{kind}/{name}`, whose address names the
// document in front and every open tab.
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { ReactElement } from 'react';
import { defineComponentSide, useComponent, useDi, useDiOptional, useIsPreviewMode, useRoute } from '@mosetta/react';
import { markInternalTile } from '@mosetta/react/internal';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { ROUTER_TOKEN } from '@mosetta/runtime/client';
import { editingSessionHubOf } from '@mosetta/content';
import { useEditingSession } from '../content/useEditingSession';
import { TooltipHost } from '../content/tooltips';
import '../content/workbenchScale.css';
import './workbenchEditor.css';
import { AddressWorkspace, WORKSPACE_TOKEN } from '../workbench/workspace';
import type { IWorkspaceState } from '../workbench/workspace';
import { WorkbenchAddress } from '../workbench/workbenchAddress';
import type { TWorkbenchView } from '../workbench/workbenchAddress';
import { ApiAddressPage } from '../content/apiView';
import { AddPalettePage } from '../content/paletteServer';
import { ScopePage } from '../content/scopesView';
import { PersonPage } from '../workbenchHome/peopleView';
import { RolePage } from '../workbenchHome/rolesView';
import { EditorArea } from './workbenchEditorParts';

const noSubscription = (): (() => void) => () => undefined;
const noState = (): IWorkspaceState | null => null;

function Editor(): ReactElement {
  // touching the session arms the workbench's services (autosave, conflicts, hotkeys, clipboard)
  useEditingSession();
  const di = useDi(DI_CONTAINER_TOKEN);
  const own = useComponent().reference;
  const route = useRoute();
  const router = useDiOptional(ROUTER_TOKEN) ?? null;
  const [workspace] = useState<AddressWorkspace | null>(() => {
    const hub = editingSessionHubOf(di);
    if (!hub) return null;
    if (di.hasByToken(WORKSPACE_TOKEN)) return di.getByToken(WORKSPACE_TOKEN) as AddressWorkspace;
    const base = WorkbenchAddress.basePathOf(route?.pattern ?? null, window.location.pathname);
    const created = new AddressWorkspace({ di, hub, reference: own, host: window, base, router });
    di.registerValueOfToken(WORKSPACE_TOKEN, created);
    return created;
  });
  useEffect(() => workspace?.attach(), [workspace]);
  const located = route ? `${route.path ?? ''}?${new URLSearchParams(route.search ?? {}).toString()}` : null;
  useEffect(() => {
    if (!workspace || !route) return;
    const address = WorkbenchAddress.parseEditorAddress(route.path ?? window.location.pathname, workspace.base, new URLSearchParams(route.search ?? {}));
    if (address) workspace.locate(address);
  }, [workspace, located]);
  const state = useSyncExternalStore(workspace?.subscribe ?? noSubscription, workspace?.snapshot ?? noState, noState);
  useEffect(() => workspace?.focusFront(), [workspace, state?.front, state?.tabs.length]);
  if (!workspace || !state) {
    return <div className="workbench-editor workbench-editor--bare"
                data-test-id="workbench-bare">The editor needs its editing session to run.</div>;
  }
  return (
    <TooltipHost>
      <EditorArea workspace={workspace}
                  state={state}
                  own={own} />
    </TooltipHost>
  );
}

function itemPageFor(view: TWorkbenchView): ReactElement | null {
  if (view.view === 'api' && view.address) return <ApiAddressPage key={view.address}
                                                                  name={view.address} />;
  if (view.view === 'distributions' && view.adding) return <AddPalettePage />;
  if (view.view === 'scopes' && view.scopeId) return <ScopePage key={view.scopeId}
                                                                id={view.scopeId} />;
  if (view.view === 'people' && view.personId) return <PersonPage key={view.personId}
                                                                  id={view.personId} />;
  if (view.view === 'roles' && view.roleId) return <RolePage key={view.roleId}
                                                             id={view.roleId} />;
  return null;
}

/** Routes non-document detail items (API address, add palette, scope, person, role) or falls through to the editor. */
function ItemOrEditor(): ReactElement {
  const route = useRoute();
  const pathname = route?.path ?? window.location.pathname;
  const base = WorkbenchAddress.basePathOf(route?.pattern ?? null, pathname);
  const view = WorkbenchAddress.parseWorkbenchPath(pathname, base, new URLSearchParams(route?.search ?? window.location.search));
  return itemPageFor(view) ?? <Editor />;
}

export function WorkbenchEditorRoute(): ReactElement | null {
  if (useIsPreviewMode()) {
    return <div className="workbench-editor workbench-editor--bare"
                data-workbench-preview-stub>An editor inside a preview does not expand</div>;
  }
  if (typeof window === 'undefined') return null; // nothing to show a server: the editor is the browser's
  return <ItemOrEditor />;
}

export default markInternalTile(defineComponentSide({
  Component: WorkbenchEditorRoute,
  defaultSettings() {
    return {};
  },
}));
