// Tab strip, canvas host, and main editor desk layout for the workbench editor page.
import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { useDi } from '@mosetta/react';
import { ProvideDiScope, useDiScope } from '@mosetta/react/internal';
import { BlockScope, DI_CONTAINER_TOKEN } from '@mosetta/di';
import { DockTab, DOCK_TAB_TOKEN } from '@mosetta/ui';
import type { ITileReference } from '@mosetta/core';
import type { IWorkspaceState, IWorkspaceTab, Workspace } from '../workbench/workspace';
import { OpenedTile, QuickPicker, TreeSplitter } from './workbenchEditorOverlays';

const PagesIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M4 2.5h5.5L12.5 5.5V13.5H4z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinejoin="round" />
    <path d="M9.5 2.5v3h3M6 8.5h4M6 10.8h4"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.3" />
  </svg>
);

const PrefabsIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M8 2.2l5.2 3v5.6L8 13.8l-5.2-3V5.2z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinejoin="round" />
    <path d="M8 8l5.2-2.8M8 8L2.8 5.2M8 8v5.8"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.2" />
  </svg>
);

const CloseIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M4.5 4.5l7 7M11.5 4.5l-7 7"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round" />
  </svg>
);

const PlusIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M8 3.2v9.6M3.2 8h9.6"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round" />
  </svg>
);

/** Exposes the active tab contract to a hosted canvas tile without leaking workspace internals. */
class WorkspaceTabHandle extends DockTab {
  constructor(
    private readonly workspace: Workspace,
    readonly id: string,
  ) {
    super();
  }

  rename(): void {
    // tab titles are derived from the session document
  }

  setMeta(): void {
    // tab metadata is read from the session document
  }

  onDidActivate(listener: () => void): () => void {
    return this.workspace.onDidActivate(this.id, listener);
  }

  front(): boolean {
    return this.workspace.snapshot().front === this.id;
  }
}

function CanvasHost({ workspace, tab, own, front }: { workspace: Workspace; tab: IWorkspaceTab; own: ITileReference; front: boolean }): ReactElement {
  const di = useDi(DI_CONTAINER_TOKEN);
  const parentScope = useDiScope();
  const [scope] = useState(() => {
    const tabScope = new BlockScope(parentScope);
    di.registerScope(tabScope);
    di.registerValueOfToken(DOCK_TAB_TOKEN, new WorkspaceTabHandle(workspace, tab.id), tabScope);
    return tabScope;
  });
  useEffect(() => () => di.disposeScope(scope), [di, scope]);
  return (
    <ProvideDiScope scope={scope}>
      <div className={`workbench__canvas${front ? '' : ' workbench__pane--hidden'}`}
           data-test-id="workbench-canvas"
           data-tab={tab.id}
           data-front={front || undefined}>
        {tab.loading ? (
          <div className="workbench__blank"
               role="status"
               data-test-id="workbench-canvas-loading">Loading {tab.doc.kind === 'prefabs' ? 'prefab' : 'page'}…</div>
        ) : (
          <OpenedTile own={own}
                      name="canvas"
                      id={`wb-canvas-${tab.id}`} />
        )}
      </div>
    </ProvideDiScope>
  );
}

function TabStrip({ workspace, state }: { workspace: Workspace; state: IWorkspaceState }): ReactElement {
  return (
    <div className="workbench__tabs"
         role="tablist"
         data-test-id="workbench-tabs">
      {state.tabs.map((tab) => {
        const front = tab.id === state.front;
        return (
          <div key={tab.id}
               className={`workbench__tab${front ? ' workbench__tab--front' : ''}`}
               role="tab"
               tabIndex={0}
               aria-selected={front}
               data-test-id="workbench-tab"
               data-tab={tab.id}
               data-tab-kind={tab.doc.kind}
               data-tab-page={tab.doc.page}
               data-tooltip={tab.doc.kind === 'prefabs' ? `The prefab ${tab.label}` : tab.label}
               onClick={() => workspace.activate(tab.id)}
               onAuxClick={(e) => {
                 if (e.button === 1) workspace.close(tab.id);
               }}
               onKeyDown={(e) => {
                 if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                   e.preventDefault();
                   workspace.activate(tab.id);
                 }
               }}>
            <span className="workbench__tab-kind">{tab.doc.kind === 'prefabs' ? PrefabsIcon : PagesIcon}</span>
            <span className="workbench__tab-label">{tab.label}</span>
            {tab.loading ? <span className="workbench__tab-loading"
                                 aria-label="Loading" /> : null}
            <button type="button"
                    className="workbench__tab-close"
                    data-test-id="workbench-tab-close"
                    aria-label={`Close ${tab.label}`}
                    data-tooltip="Close this tab"
                    onClick={(e) => {
                      e.stopPropagation();
                      workspace.close(tab.id);
                    }}>
              {CloseIcon}
            </button>
          </div>
        );
      })}
      <button type="button"
              className={`workbench__tab-new${state.picker ? ' workbench__tab-new--on' : ''}`}
              data-test-id="workbench-tab-new"
              aria-label="Open a page or a prefab"
              aria-expanded={state.picker !== null}
              data-tooltip="Open another page or prefab — the pages, right here"
              onClick={() => workspace.togglePicker(state.picker ?? 'pages')}>
        {PlusIcon}
      </button>
    </div>
  );
}

/** The editor layout: open tabs over the tree column and lazily-mounted document canvases. */
export function EditorArea({ workspace, state, own }: { workspace: Workspace; state: IWorkspaceState; own: ITileReference }): ReactElement {
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const treeWidth = dragWidth ?? state.treeWidth;
  const treePending = state.front === null || state.tabs.some((tab) => tab.id === state.front && tab.loading);
  const [visited, setVisited] = useState<ReadonlySet<string>>(() => new Set(state.front ? [state.front] : []));
  useEffect(() => {
    if (state.front && !visited.has(state.front)) setVisited((prev) => new Set(prev).add(state.front!));
  }, [state.front]);
  return (
    <div className="workbench__editor"
         data-test-id="workbench-editor"
         data-tree-shown={state.treeShown || undefined}>
      <TabStrip workspace={workspace}
                state={state} />
      <div className={`workbench__desk${dragWidth !== null ? ' workbench__desk--resizing' : ''}`}>
        {state.picker ? <QuickPicker workspace={workspace}
                                     kind={state.picker}
                                     own={own} /> : null}
        <aside className={`workbench__tree${state.treeShown ? '' : ' workbench__pane--hidden'}`}
               data-test-id="workbench-tree"
               data-tree-width={treeWidth}
               data-tree-pending={treePending || undefined}
               style={{ width: `${treeWidth}px` }}>
          <OpenedTile own={own}
                      name="treeView"
                      id="wb-tree" />
        </aside>
        {state.treeShown ? (
          <TreeSplitter width={treeWidth}
                        onPreview={setDragWidth}
                        onCommit={(width) => workspace.setTreeWidth(width)} />
        ) : null}
        <div className="workbench__canvases">
          {state.tabs.length === 0 ? (
            <div className="workbench__blank"
                 data-test-id="workbench-blank">
              <p>Nothing is open. Pick a page or a prefab to edit.</p>
              <button type="button"
                      className="workbench__button"
                      onClick={() => workspace.go('pages')}>
                The pages
              </button>
            </div>
          ) : null}
          {state.tabs.filter((tab) => tab.id === state.front || visited.has(tab.id)).map((tab) => (
            <CanvasHost key={tab.id}
                        workspace={workspace}
                        tab={tab}
                        own={own}
                        front={tab.id === state.front} />
          ))}
        </div>
      </div>
    </div>
  );
}
