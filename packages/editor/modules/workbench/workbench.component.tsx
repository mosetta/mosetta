// The WORKBENCH SHELL: the two columns every dashboard has — a navigation sidebar on the left,
// the content on the right — in place of the dock. The sidebar names the project, offers Home,
// Pages and Prefabs, lists what was opened lately and, at the bottom, who is signed in. The
// content follows the address (workbenchAddress): Home with the site itself, a list of pages or
// prefabs, or the editor — the tree beside a canvas, with the open documents as tabs above it.
//
// The canvas of a tab is mounted on its FIRST visit and stays MOUNTED from then on: a tab that
// was visited once is shown again as it was left, not rebuilt (each canvas is an iframe with a
// realm of its own — rebuilding one on every switch would make tabs slow and forgetful), and a
// tab restored behind the front one waits for its first visit instead of loading alongside. So
// does the editor as a whole stay mounted while Home or a list shows. The pieces are the editor's own modules opened by reference (the canvas, the
// tree, the pages list) — a tab is a component, the way a dock tab was.
import { defineComponentModule, markInternalModule } from '@mosetta/react';
import { ModuleTreeNodeRenderer, ProvideDiScope, useComponent, useDi, useDiScope, useIsPreviewMode, useRoute } from '@mosetta/react';
import { BlockScope, DI_CONTAINER_TOKEN } from '@mosetta/di';
import { DockTab, DOCK_TAB_TOKEN, Mosaic } from '@mosetta/ui';
import { ContentKind, editingSessionHubOf } from '@mosetta/content';
import type { IModuleReference } from '@mosetta/core';
import { ReactNode, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useServerAction } from '@mosetta/react/server-action';
import { listPagesToken } from '../content/contentCommon';
import { siblingReference } from '../content/moduleSiblings';
import { useEditingSession } from '../content/useEditingSession';
import { TooltipHost } from '../content/tooltips';
import '../content/workbenchScale.css';
import './workbench.css';
import { AddressWorkspace, IWorkspaceState, IWorkspaceTab, TREE_WIDTH_MAX, TREE_WIDTH_MIN, Workspace, WORKSPACE_TOKEN } from './workspace';
import { basePathOf } from './workbenchAddress';
import { IProjectInfo, useProjectInfo } from './projectInfo';

// ---- icons -------------------------------------------------------------------------------------

const HomeIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M2.5 7.5L8 2.8l5.5 4.7M4 6.8V13h3V9.5h2V13h3V6.8"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinejoin="round" />
  </svg>
);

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

/** the sidebar folds to its icons and back: chevrons pointing where it goes */
const FoldIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M9.5 3.5L5 8l4.5 4.5M13 3.5L8.5 8l4.5 4.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round" />
  </svg>
);

const UnfoldIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M6.5 3.5L11 8l-4.5 4.5M3 3.5L7.5 8 3 12.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round" />
  </svg>
);

const PinIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M9.8 2.2l4 4-1.4 1.4-.7-.7-2.6 2.6.3 2.8-1.4 1.4-2.6-2.6L2.6 14 2 13.4l2.9-2.8-2.6-2.6 1.4-1.4 2.8.3 2.6-2.6-.7-.7z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinejoin="round" />
  </svg>
);

const OutIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M6.5 3.5H3.5v9h9V9.5M9 3.5h3.5V7M12.5 3.5L7.5 8.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round" />
  </svg>
);

// ---- the tab handle --------------------------------------------------------------------------

/**
 * The CURRENT TAB as the canvas sees it — the same cooperation contract a dock hands its panels,
 * so the canvas keys its session by the tab and wakes when the tab comes to the front. The title
 * is not the canvas's to set here: the workspace names a tab after the document its session
 * holds, which says the same thing without a word from the canvas.
 */
class WorkspaceTabHandle extends DockTab {
  constructor(
    private readonly workspace: Workspace,
    readonly id: string,
  ) {
    super();
  }

  rename(): void {
    // the tab's words come from its session (see workspace.tabLabelOf)
  }

  setMeta(): void {
    // the document a tab holds is read from its session, never from a report
  }

  onDidActivate(listener: () => void): () => void {
    return this.workspace.onDidActivate(this.id, listener);
  }

  front(): boolean {
    return this.workspace.snapshot().front === this.id;
  }
}

// ---- pieces ------------------------------------------------------------------------------------

/** a sibling module of the editor, opened by reference — the way a dock opens a component tab */
function Opened({ own, name, id, settings }: { own: IModuleReference; name: string; id: string; settings?: Record<string, unknown> }) {
  return (
    <ModuleTreeNodeRenderer moduleTreeNode={{
      id,
      reference: siblingReference(own, name),
      children: [],
      ...(settings ? { settings } : {}),
    }}
                            inheritedSsr={false} />
  );
}

/**
 * One canvas, mounted for as long as its tab is open, shown while the tab is in front. Its own
 * DI scope carries the tab handle; the canvas resolves it up the scope chain.
 */
function CanvasHost({ workspace, tab, own, front }: { workspace: Workspace; tab: IWorkspaceTab; own: IModuleReference; front: boolean }) {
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
        <Opened own={own}
                name="canvas"
                id={`wb-canvas-${tab.id}`} />
      </div>
    </ProvideDiScope>
  );
}

/** the open documents as tabs — a browser's tab row, the one in front standing out */
function TabStrip({ workspace, state }: { workspace: Workspace; state: IWorkspaceState }) {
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
                 if (e.button === 1) workspace.close(tab.id); // the middle button closes, as in a browser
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

/**
 * The QUICK PICKER: the compact pages (or prefabs) list in a popover under the tabs — another
 * page is a click away without leaving the editor for the Pages view. Escape and a click
 * outside close it; so does opening a document (the workspace closes it).
 */
function Picker({ workspace, kind, own }: { workspace: Workspace; kind: ContentKind; own: IModuleReference }) {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!el) return undefined;
    const doc = el.ownerDocument;
    const onPointerDown = (e: PointerEvent): void => {
      const target = e.target as Element | null;
      // the "+" that toggles the picker handles itself; a click anywhere else outside closes
      if (target && (el.contains(target) || target.closest('[data-test-id="workbench-tab-new"]'))) return;
      workspace.closePicker();
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') workspace.closePicker();
    };
    doc.addEventListener('pointerdown', onPointerDown, true);
    doc.addEventListener('keydown', onKeyDown);
    return () => {
      doc.removeEventListener('pointerdown', onPointerDown, true);
      doc.removeEventListener('keydown', onKeyDown);
    };
  }, [el, workspace]);
  return (
    <>
      {/* the backdrop: the desk under the picker is mostly an iframe, where a click never reaches
          this document — so a layer of our own takes it and closes the picker */}
      <div className="workbench__picker-backdrop"
           data-test-id="workbench-picker-backdrop"
           onPointerDown={() => workspace.closePicker()} />
      <div ref={setEl}
           className="workbench__picker"
           role="dialog"
           aria-label={kind === 'prefabs' ? 'Open a prefab' : 'Open a page'}
           data-test-id="workbench-picker"
           data-kind={kind}>
        <div className="workbench__picker-switch"
             role="tablist">
          {(['pages', 'prefabs'] as const).map((choice) => (
            <button key={choice}
                    type="button"
                    role="tab"
                    className={`workbench__picker-choice${kind === choice ? ' workbench__picker-choice--on' : ''}`}
                    aria-selected={kind === choice}
                    data-test-id={`workbench-picker-${choice}`}
                    onClick={() => {
                      if (kind !== choice) workspace.togglePicker(choice);
                    }}>
              {choice === 'pages' ? 'Pages' : 'Prefabs'}
            </button>
          ))}
        </div>
        <div className="workbench__picker-list">
          <Opened own={own}
                  name="pagesPanel"
                  id={`wb-picker-${kind}`}
                  settings={{ kind, compact: true }} />
        </div>
      </div>
    </>
  );
}

/**
 * The handle between the tree and the canvas: dragging it sets the tree's width for the document
 * in front. The width is held here while the drag lasts (every move would otherwise go through
 * the workspace and the address) and committed on release. Pointer capture keeps the drag on the
 * handle; the canvases stop taking pointer events meanwhile — an iframe would swallow the drag.
 */
function Splitter({ width, onPreview, onCommit }: { width: number; onPreview: (width: number | null) => void; onCommit: (width: number) => void }) {
  const drag = useRef<{ startX: number; startWidth: number; width: number } | null>(null);
  const fit = (value: number): number => Math.min(TREE_WIDTH_MAX, Math.max(TREE_WIDTH_MIN, Math.round(value)));
  return (
    <div className="workbench__splitter"
         role="separator"
         aria-orientation="vertical"
         aria-label="Resize the tree"
         aria-valuenow={width}
         data-test-id="workbench-splitter"
         data-tooltip="Drag to make the tree wider or narrower — remembered for this page"
         onPointerDown={(e) => {
           if (e.button !== 0) return;
           e.preventDefault();
           drag.current = { startX: e.clientX, startWidth: width, width };
           e.currentTarget.setPointerCapture?.(e.pointerId);
           onPreview(width);
         }}
         onPointerMove={(e) => {
           if (!drag.current) return;
           drag.current.width = fit(drag.current.startWidth + (e.clientX - drag.current.startX));
           onPreview(drag.current.width);
         }}
         onPointerUp={(e) => {
           if (!drag.current) return;
           const committed = drag.current.width;
           drag.current = null;
           e.currentTarget.releasePointerCapture?.(e.pointerId);
           onPreview(null);
           onCommit(committed);
         }}
         onPointerCancel={() => {
           drag.current = null;
           onPreview(null);
         }} />
  );
}

/** the editor: the tabs over the desk — the tree column beside the canvas in front */
function EditorArea({ workspace, state, own, shown }: { workspace: Workspace; state: IWorkspaceState; own: IModuleReference; shown: boolean }) {
  // the width while a drag lasts; null between drags — the workspace's word then
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const treeWidth = dragWidth ?? state.treeWidth;
  // a canvas is mounted on the tab's FIRST visit and kept from then on: after a reload only the
  // tab in front loads its preview — every restored tab loading at once would keep the one the
  // author actually looks at waiting behind the others
  const [visited, setVisited] = useState<ReadonlySet<string>>(() => new Set(state.front ? [state.front] : []));
  useEffect(() => {
    if (state.front && !visited.has(state.front)) setVisited((prev) => new Set(prev).add(state.front!));
  }, [state.front]);
  return (
    <div className={`workbench__editor${shown ? '' : ' workbench__pane--hidden'}`}
         data-test-id="workbench-editor"
         data-tree-shown={state.treeShown || undefined}>
      <TabStrip workspace={workspace}
                state={state} />
      <div className={`workbench__desk${dragWidth !== null ? ' workbench__desk--resizing' : ''}`}>
        {state.picker ? <Picker workspace={workspace}
                                kind={state.picker}
                                own={own} /> : null}
        <aside className={`workbench__tree${state.treeShown ? '' : ' workbench__pane--hidden'}`}
               data-test-id="workbench-tree"
               data-tree-width={treeWidth}
               style={{ width: `${treeWidth}px` }}>
          <Opened own={own}
                  name="treeView"
                  id="wb-tree" />
        </aside>
        {state.treeShown ? (
          <Splitter width={treeWidth}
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

const projectNameOf = (host: string): string => host.split(':')[0].split('.')[0] || host;

/** the screen the Home preview shows the site on: a common desktop, 16:10 */
const DESKTOP_WIDTH = 1440;
const DESKTOP_HEIGHT = 900;

/**
 * Home: the project — its name and addresses, the site itself as it is published (half the
 * width: a window, not a wall), and beside it what is worth knowing at a glance: how many pages
 * are live and how many drafts are in progress, the prefabs, the public address, the live routes
 * each a step into the editor. The site's frame loads behind a blur and a spinner — a blank
 * white card while a page loads reads as broken.
 */
function HomeView({ project, workspace }: { project: IProjectInfo; workspace: Workspace }) {
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  const addresses = [origin, ...(project.publicOrigin && project.publicOrigin !== origin ? [project.publicOrigin] : [])];
  // the listings the pages views hold already (the same cache entries) — counted here
  const pages = useServerAction({ token: listPagesToken, input: { kind: 'pages' } });
  const prefabs = useServerAction({ token: listPagesToken, input: { kind: 'prefabs' } });
  const listed = pages.isSuccess() && pages.serverData.ok ? pages.serverData.pages : null;
  const prefabList = prefabs.isSuccess() && prefabs.serverData.ok ? prefabs.serverData.pages : null;
  const live = listed?.filter((page) => page.meta.live != null && !page.meta.locked) ?? [];
  const drafts = listed?.reduce((sum, page) => sum + page.drafts.length, 0) ?? 0;
  const [frameLoaded, setFrameLoaded] = useState(false);
  // the site believes it is on a desktop screen (DESKTOP_WIDTH wide) and is scaled down into its
  // half of the page: a page honestly squeezed into half a screen looks like a phone's, which is
  // not what the author published
  const [previewBox, setPreviewBox] = useState<HTMLDivElement | null>(null);
  const [previewSize, setPreviewSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  useEffect(() => {
    if (!previewBox) return undefined;
    const measure = () => setPreviewSize({ width: previewBox.clientWidth, height: previewBox.clientHeight });
    measure();
    const Observer = previewBox.ownerDocument.defaultView?.ResizeObserver;
    if (!Observer) return undefined;
    const observer = new Observer(measure);
    observer.observe(previewBox);
    return () => observer.disconnect();
  }, [previewBox]);
  const previewScale = previewSize.width ? Math.min(previewSize.width / DESKTOP_WIDTH, previewSize.height / DESKTOP_HEIGHT) : 1;
  const bare = (address: string) => address.replace(/^https?:\/\//, '');
  return (
    <div className="workbench__home"
         data-test-id="workbench-home">
      <header className="workbench__home-head">
        <Mosaic seed={projectNameOf(project.host)}
                size={48}
                className="workbench__home-mosaic" />
        <div>
          <h1 className="workbench__home-name">{projectNameOf(project.host)}</h1>
          <div className="workbench__home-addresses">
            {addresses.map((address) => (
              <a key={address}
                 className="workbench__home-address"
                 href={address}
                 target="_blank"
                 rel="noreferrer">
                {bare(address)}
                {OutIcon}
              </a>
            ))}
          </div>
        </div>
      </header>
      <div className="workbench__home-body">
        <section className="workbench__home-card">
          <div className="workbench__home-card-head">
            <span className="workbench__home-card-title">The home page, as published</span>
            <span className="workbench__home-card-actions">
              <a className="workbench__button workbench__button--ghost"
                 href="/"
                 target="_blank"
                 rel="noreferrer">
                Open the site
              </a>
              <button type="button"
                      className="workbench__button"
                      onClick={() => workspace.go('pages')}>
                Edit the pages
              </button>
            </span>
          </div>
          {/* the live site, as a reader gets it: the editor's own window keeps nothing of it */}
          <div ref={setPreviewBox}
               className={`workbench__home-preview${frameLoaded ? '' : ' workbench__home-preview--loading'}`}
               data-test-id="workbench-home-preview"
               data-loaded={frameLoaded || undefined}
               data-preview-scale={previewScale.toFixed(3)}>
            <iframe className="workbench__home-frame"
                    title="The site's home page"
                    src="/"
                    loading="lazy"
                    style={{ width: `${DESKTOP_WIDTH}px`, height: `${DESKTOP_HEIGHT}px`, transform: `scale(${previewScale})` }}
                    onLoad={() => setFrameLoaded(true)} />
            {frameLoaded ? null : (
              <div className="workbench__home-veil"
                   aria-label="Loading the home page">
                <span className="workbench__spinner" />
              </div>
            )}
          </div>
        </section>
        <aside className="workbench__home-facts"
               data-test-id="workbench-home-facts">
          <div className="workbench__home-fact-row">
            <button type="button"
                    className="workbench__home-fact workbench__home-fact--button"
                    onClick={() => workspace.go('pages')}>
              <span className="workbench__home-fact-value">{listed ? live.length : '…'}</span>
              <span className="workbench__home-fact-label">published {live.length === 1 ? 'page' : 'pages'}{listed && drafts ? ` · ${drafts} ${drafts === 1 ? 'draft' : 'drafts'} in progress` : ''}</span>
            </button>
            <button type="button"
                    className="workbench__home-fact workbench__home-fact--button"
                    onClick={() => workspace.go('prefabs')}>
              <span className="workbench__home-fact-value">{prefabList ? prefabList.length : '…'}</span>
              <span className="workbench__home-fact-label">{prefabList?.length === 1 ? 'prefab' : 'prefabs'}</span>
            </button>
          </div>
          <div className="workbench__home-fact">
            <span className="workbench__home-fact-value workbench__home-fact-value--address">
              {project.publicOrigin ? bare(project.publicOrigin) : bare(origin)}
            </span>
            <span className="workbench__home-fact-label">
              {project.publicOrigin ? 'the public address — readers get the pages there' : 'the address readers get the pages at'}
            </span>
          </div>
          {live.length > 0 ? (
            <div className="workbench__home-fact workbench__home-routes">
              <span className="workbench__home-fact-label">live routes</span>
              <ul className="workbench__home-route-list">
                {live.slice(0, 10).map((page) => (
                  <li key={page.name}>
                    <button type="button"
                            className="workbench__home-route"
                            data-test-id="workbench-home-route"
                            data-page={page.name}
                            data-tooltip={`Open ${page.livePattern ?? page.name} in the editor`}
                            onClick={() => workspace.open({ kind: 'pages', page: page.name })}>
                      <span className="workbench__home-route-path">{page.livePattern ?? page.name}</span>
                      <span className="workbench__home-route-rev">r{page.meta.live}</span>
                    </button>
                  </li>
                ))}
                {live.length > 10 ? (
                  <li className="workbench__home-route-more">…and {live.length - 10} more — see the pages</li>
                ) : null}
              </ul>
            </div>
          ) : null}
        </aside>
      </div>
    </div>
  );
}

function NavItem({ active, onClick, icon, children, testId, tooltip }: { active: boolean; onClick: () => void; icon: ReactNode; children: ReactNode; testId: string; tooltip?: string }) {
  return (
    <button type="button"
            className={`workbench__nav-item${active ? ' workbench__nav-item--active' : ''}`}
            data-test-id={testId}
            data-tooltip={tooltip}
            aria-current={active ? 'page' : undefined}
            onClick={onClick}>
      <span className="workbench__nav-icon">{icon}</span>
      <span className="workbench__nav-label">{children}</span>
    </button>
  );
}

/**
 * The sidebar: the project, the ways around, what was opened lately, who is here. COMPACT, it
 * keeps the icons alone — the editor folds it so the tree and the canvas get the width; a pin
 * keeps it open regardless.
 */
function Sidebar({ workspace, state, project }: { workspace: Workspace; state: IWorkspaceState; project: IProjectInfo }) {
  const { view, sidebarCompact: compact, sidebarPinned: pinned } = state;
  const listShown = (kind: ContentKind): boolean => (view.view === 'list' && view.kind === kind)
    || (view.view === 'editor' && view.kind === kind);
  const signOut = project.signedIn && project.authOrigin
    ? `${project.authOrigin}/logout?return=${encodeURIComponent(`${window.location.origin}/`)}`
    : null;
  const name = projectNameOf(project.host);
  return (
    <nav className={`workbench__sidebar${compact ? ' workbench__sidebar--compact' : ''}`}
         data-test-id="workbench-sidebar"
         data-compact={compact || undefined}
         data-pinned={pinned || undefined}>
      <div className="workbench__sidebar-head">
        <button type="button"
                className="workbench__project"
                data-test-id="workbench-project"
                data-tooltip={compact ? `${name} — Home` : undefined}
                onClick={() => workspace.go('home')}>
          <Mosaic seed={name}
                  size={24} />
          <span className="workbench__project-name">{name}</span>
        </button>
        {compact ? null : (
          <>
            <button type="button"
                    className={`workbench__sidebar-button${pinned ? ' workbench__sidebar-button--on' : ''}`}
                    data-test-id="workbench-sidebar-pin"
                    aria-pressed={pinned}
                    aria-label={pinned ? 'Unpin the sidebar' : 'Pin the sidebar open'}
                    data-tooltip={pinned ? 'Unpin: the sidebar folds again when the editor opens' : 'Pin the sidebar open — it never folds on its own'}
                    onClick={() => workspace.setSidebarPinned(!pinned)}>
              {PinIcon}
            </button>
            <button type="button"
                    className="workbench__sidebar-button"
                    data-test-id="workbench-sidebar-fold"
                    aria-label="Fold the sidebar"
                    data-tooltip="Fold the sidebar to its icons"
                    onClick={() => workspace.setSidebarCompact(true)}>
              {FoldIcon}
            </button>
          </>
        )}
      </div>
      {compact ? (
        <button type="button"
                className="workbench__sidebar-button workbench__sidebar-button--unfold"
                data-test-id="workbench-sidebar-unfold"
                aria-label="Unfold the sidebar"
                data-tooltip="Unfold the sidebar"
                onClick={() => workspace.setSidebarCompact(false)}>
          {UnfoldIcon}
        </button>
      ) : null}
      <div className="workbench__nav">
        <NavItem active={view.view === 'home'}
                 testId="workbench-nav-home"
                 icon={HomeIcon}
                 tooltip={compact ? 'Home' : undefined}
                 onClick={() => workspace.go('home')}>
          Home
        </NavItem>
        <NavItem active={listShown('pages')}
                 testId="workbench-nav-pages"
                 icon={PagesIcon}
                 tooltip={compact ? 'Pages' : undefined}
                 onClick={() => workspace.go('pages')}>
          Pages
        </NavItem>
        <NavItem active={listShown('prefabs')}
                 testId="workbench-nav-prefabs"
                 icon={PrefabsIcon}
                 tooltip={compact ? 'Prefabs' : undefined}
                 onClick={() => workspace.go('prefabs')}>
          Prefabs
        </NavItem>
      </div>
      {state.recent.length > 0 && !compact ? (
        <div className="workbench__recent"
             data-test-id="workbench-recent">
          <div className="workbench__recent-title">Recent</div>
          {state.recent.map((entry) => (
            <button key={`${entry.kind}:${entry.page}`}
                    type="button"
                    className="workbench__recent-item"
                    data-recent-kind={entry.kind}
                    data-recent-page={entry.page}
                    data-tooltip={entry.kind === 'prefabs' ? `Open the prefab ${entry.title}` : `Open ${entry.title}`}
                    onClick={() => workspace.open({ kind: entry.kind, page: entry.page })}>
              <span className="workbench__nav-icon">{entry.kind === 'prefabs' ? PrefabsIcon : PagesIcon}</span>
              <span className="workbench__recent-label">{entry.title}</span>
            </button>
          ))}
        </div>
      ) : null}
      <div className="workbench__account"
           data-test-id="workbench-account"
           data-tooltip={compact ? (project.signedIn?.login ?? (project.described ? 'Not signed in' : 'Local workbench')) : undefined}>
        {project.signedIn ? (
          <>
            <Mosaic seed={project.signedIn.login.toLowerCase()}
                    size={28}
                    className="workbench__account-mosaic" />
            <span className="workbench__account-login">{project.signedIn.login}</span>
            {signOut ? <a className="workbench__account-out"
                          href={signOut}>Sign out</a> : null}
          </>
        ) : (
          <>
            <Mosaic seed="mosetta"
                    size={28}
                    className="workbench__account-mosaic" />
            <span className="workbench__account-login">{project.described ? 'Not signed in' : 'Local workbench'}</span>
          </>
        )}
      </div>
    </nav>
  );
}

// ---- the shell ---------------------------------------------------------------------------------

const noSubscription = (): (() => void) => () => undefined;
const noState = (): IWorkspaceState | null => null;

function Shell() {
  // touching the session arms the workbench's services (autosave, conflicts, hotkeys, clipboard)
  useEditingSession();
  const di = useDi(DI_CONTAINER_TOKEN);
  const own = useComponent().reference;
  const route = useRoute();
  const project = useProjectInfo();
  // the workspace is born with the shell — BEFORE any canvas renders, so every restored tab's
  // session is keyed by the time its canvas asks for it; one per container, kept across remounts
  const [workspace] = useState<AddressWorkspace | null>(() => {
    const hub = editingSessionHubOf(di);
    if (!hub) return null;
    if (di.hasByToken(WORKSPACE_TOKEN)) return di.getByToken(WORKSPACE_TOKEN) as AddressWorkspace;
    const created = new AddressWorkspace(di, hub, own, window, basePathOf(route?.pattern ?? null, window.location.pathname));
    di.registerValueOfToken(WORKSPACE_TOKEN, created);
    return created;
  });
  useEffect(() => workspace?.attach(), [workspace]);
  const state = useSyncExternalStore(workspace?.subscribe ?? noSubscription, workspace?.snapshot ?? noState, noState);
  // every canvas claims the focus as it mounts — the one in front takes it back after them
  useEffect(() => workspace?.focusFront(), [workspace, state?.front, state?.tabs.length]);
  if (!workspace || !state) {
    return <div className="workbench workbench--bare"
                data-test-id="workbench-bare">The workbench needs its editing session to run.</div>;
  }
  const { view } = state;
  return (
    <TooltipHost>
      <div className="workbench"
           data-test-id="workbench"
           data-view={view.view}
           data-kind={view.view === 'home' ? undefined : view.kind}>
        <Sidebar workspace={workspace}
                 state={state}
                 project={project} />
        <main className="workbench__main">
          {view.view === 'home' ? <HomeView project={project}
                                            workspace={workspace} /> : null}
          <div className={`workbench__list${view.view === 'list' && view.kind === 'pages' ? '' : ' workbench__pane--hidden'}`}
               data-test-id="workbench-pages">
            <Opened own={own}
                    name="pagesPanel"
                    id="wb-pages"
                    settings={{ kind: 'pages' }} />
          </div>
          <div className={`workbench__list${view.view === 'list' && view.kind === 'prefabs' ? '' : ' workbench__pane--hidden'}`}
               data-test-id="workbench-prefabs">
            <Opened own={own}
                    name="pagesPanel"
                    id="wb-prefabs"
                    settings={{ kind: 'prefabs' }} />
          </div>
          <EditorArea workspace={workspace}
                      state={state}
                      own={own}
                      shown={view.view === 'editor'} />
        </main>
      </div>
    </TooltipHost>
  );
}

function WorkbenchBlock() {
  // a workbench inside a preview must not open canvases of its own (an iframe in an iframe,
  // forever, when the workbench page previews itself)
  if (useIsPreviewMode()) {
    return <div className="workbench workbench--bare"
                data-workbench-preview-stub>A workbench inside a preview does not expand</div>;
  }
  if (typeof window === 'undefined') return null; // nothing to show a server: the shell is the browser's
  return <Shell />;
}

export default markInternalModule(defineComponentModule({
  Component: WorkbenchBlock,
  defaultSettings() {
    return {};
  },
}));
