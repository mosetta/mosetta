import { defineComponentModule } from '@distrojs/react';
import { windowEvents } from '@distrojs/runtime/dom';
import { useServerAction } from '@distrojs/react/server-action';
import { useComponent, useDi, useDiOptional, useSettings } from '@distrojs/react';
import { DI_CONTAINER_TOKEN } from '@distrojs/di';
import { DockLayout, IDockWant, DOCK_LAYOUT_TOKEN, DOCK_TAB_TOKEN } from '@distrojs/ui';
import { siblingReference } from '../content/moduleSiblings';
import './pagesPanel.css';
import { useEffect, useRef } from 'react';
import { EServerActionStart } from '@distrojs/server-action/client';
import { EditingSession, EditingSessionHub, editingSessionHubOf, IContentEntity } from '@distrojs/content';
import type { IModuleReference } from '@distrojs/core';
import { createPageDraftToken, listPagesToken, loadPageDraftToken, publishPageToken } from '../content/contentCommon';
import { useEditingSession } from '../content/useEditingSession';

// The dock's "arrange this working set" event — the fallback when the DI contract is absent:
// the dock is a block of another system (@distrojs/ui-kit-react).
const DOCK_ARRANGE_EVENT = 'distrojs-ui:dock-arrange';
const DEFAULT_CANVAS_SLOT = 'canvas';
const DEFAULT_EDITING_SLOTS = ['tree', 'palette', 'settings'];

// what each editing panel IS when the workbench has to be wound up from nothing: the sibling
// module to open by reference, its tab title and its side of the canvas. An authored panel with
// the same id always wins the resolution — this is the bootstrap, not the override.
const EDITING_ROLES: Record<string, { module: string; title: string; dock: 'left' | 'right' | 'center' }> = {
  canvas: { module: 'canvas', title: 'Canvas', dock: 'center' },
  tree: { module: 'treeView', title: 'Tree', dock: 'left' },
  palette: { module: 'palette', title: 'Palette', dock: 'left' },
  settings: { module: 'settings', title: 'Settings', dock: 'right' },
};

function wantOf(own: IModuleReference, id: string): IDockWant {
  const role = EDITING_ROLES[id];
  return role
    ? { id, reference: siblingReference(own, role.module), title: role.title, dock: role.dock }
    : { id };
}

interface IPagesPanelSettings {
  /**
   * Dock panel that holds the preview — opening a draft for editing arranges the workbench
   * around it. Optional with a default: settings are copied into a node when it is INSERTED and
   * never merged at runtime, so a page composed before this setting existed carries no value for it.
   */
  readonly canvasSlot?: string;
  /** the editing companions the arrangement asks for beside the canvas */
  readonly editingSlots?: string[];
}

// The pages panel: revisioned pages of the connected provider with draft/publish controls —
// the first genuine consumer of the client slice's MUTATION path: both mutations invalidate
// the 'pages' tag, so the visible list refetches by itself (stale-while-refetch, no spinner blink).
interface IPageRowProps {
  readonly entity: IContentEntity;
  readonly canvasSlot: string;
  readonly editingSlots: string[];
  readonly layout: DockLayout | null;
  /** this panel's own canonical reference — sibling references for the bootstrap derive from it */
  readonly own: IModuleReference;
}

/**
 * WHERE a draft that is not open anywhere should live — the browser-tab logic:
 * a VACANT canvas is occupied; every canvas busy → a FRESH canvas tab beside them; no canvas at
 * all → the authored arrangement (the mounting canvas adopts the default session). What a canvas
 * holds is read from the HUB (the session keyed by its tab id), never from tab metas: dockview
 * unmounts inactive tabs, and an unmounted canvas reports no meta while its session knows its
 * draft regardless. The target SESSION is keyed by the tab id BEFORE the canvas mounts, so the
 * opened document cannot race the mount into the wrong canvas.
 */
function placeForDraft(
  layout: DockLayout | null,
  hub: EditingSessionHub | null,
  own: IModuleReference,
  canvasSlot: string,
): { target: EditingSession | null; primary: IDockWant } {
  const canvasWant = wantOf(own, canvasSlot);
  if (!layout || !hub) return { target: null, primary: canvasWant };
  const canvases = layout.tabs().filter((tab) => tab.id === canvasSlot
    || (canvasWant.reference !== undefined && tab.reference === canvasWant.reference));
  if (canvases.length === 0) return { target: null, primary: canvasWant };
  const vacant = canvases.find((tab) => !hub.peek(tab.id)?.snapshot().draftId);
  if (vacant) {
    hub.activate(vacant.id);
    return { target: hub.sessionFor(vacant.id), primary: { id: vacant.id } };
  }
  const freshId = layout.openComponent(
    { reference: canvasWant.reference!, title: 'Canvas' },
    { fresh: true, beside: canvases[0].id },
  );
  if (!freshId) return { target: null, primary: canvasWant };
  hub.activate(freshId);
  return { target: hub.sessionFor(freshId), primary: { id: freshId } };
}

function PageRow({ entity, canvasSlot, editingSlots, layout, own }: IPageRowProps) {
  const createDraft = useServerAction({ token: createPageDraftToken, start: EServerActionStart.START_MANUAL });
  const publish = useServerAction({ token: publishPageToken, start: EServerActionStart.START_MANUAL });
  const load = useServerAction({ token: loadPageDraftToken, start: EServerActionStart.START_MANUAL });
  const { session } = useEditingSession();
  const hub = editingSessionHubOf(useDi(DI_CONTAINER_TOKEN));
  const busy = createDraft.isLoading() || publish.isLoading();
  /** the session an in-flight load should open into — captured when the placement was decided */
  const openTargetRef = useRef<EditingSession | null>(null);

  const arrangeAround = (primary: IDockWant): void => {
    if (layout) layout.arrange(primary, editingSlots.map((id) => wantOf(own, id)));
    else windowEvents.emit(DOCK_ARRANGE_EVENT, { primary: primary.id ?? canvasSlot, companions: editingSlots });
  };

  /**
   * Editing means "show me this draft in a workbench shaped for editing": a tab ALREADY showing
   * this draft (canvas tabs report their draft in the tab meta) is simply activated — its own
   * session holds the document. Otherwise the draft is PLACED (vacant canvas / fresh canvas tab /
   * authored arrangement) and opened into the placed session. The layout manager is optional
   * (useDiOptional): outside a contract-aware dock the window event still asks for the layout.
   */
  const openForEdit = (draftId: string): void => {
    // "already open" is a HUB question (the session keyed by the tab id) — tab metas vanish
    // with dockview's unmounting of inactive tabs
    const openTab = hub ? layout?.tabs().find((tab) => hub.peek(tab.id)?.snapshot().draftId === draftId) : undefined;
    if (openTab) {
      layout!.activate(openTab.id);
      hub!.activate(openTab.id);
      arrangeAround({ id: openTab.id });
      return;
    }
    const placed = placeForDraft(layout, hub, own, canvasSlot);
    const into = placed.target ?? session;
    const loaded = load.isSuccess() && load.serverData.ok ? load.serverData.draft : null;
    if (into.snapshot().pageName !== entity.name || into.snapshot().draftId !== draftId) {
      // a cached answer will not re-run the effect below — open it here instead of waiting
      if (loaded && loaded.name === entity.name && loaded.id === draftId) {
        into.openPage(loaded.name, loaded.id, loaded.doc);
      } else {
        openTargetRef.current = placed.target;
        load.start!({ name: entity.name, draftId });
      }
    }
    arrangeAround(placed.primary);
  };

  // editing opens THROUGH the session — an explicit "edit" on a draft loads its doc,
  // and a freshly created draft opens itself (createPageDraft returns { draftId, page });
  // a fresh draft is the START of editing, so it is placed and arranged the same way
  useEffect(() => {
    if (load.isSuccess() && load.serverData.ok) {
      const { draft } = load.serverData;
      const into = openTargetRef.current ?? session;
      openTargetRef.current = null;
      into.openPage(draft.name, draft.id, draft.doc);
    }
  }, [load, session]);
  useEffect(() => {
    if (createDraft.isSuccess() && createDraft.serverData.ok) {
      const placed = placeForDraft(layout, hub, own, canvasSlot);
      (placed.target ?? session).openPage(entity.name, createDraft.serverData.draftId, createDraft.serverData.page);
      arrangeAround(placed.primary);
    }
  }, [createDraft, session, entity.name, canvasSlot, editingSlots, layout, hub, own]);

  // TWO axes: the publish history (immutable versions, newest live) and the flat draft list
  const revisions = Object.entries(entity.meta.versions)
    .map(([rev, status]) => ({ rev: Number(rev), status }))
    .sort((a, b) => a.rev - b.rev);
  const drafts = [...entity.drafts].sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  return (
    <li className="pages-panel__page"
        data-test-id="pages-page-row"
        data-page={entity.name}>
      <span className="pages-panel__name">{entity.name}</span>
      <span className="pages-panel__revisions">
        {revisions.map(({ rev, status }) => (
          <span key={rev}
                className={`pages-panel__rev pages-panel__rev--${status}`}
                data-test-id="pages-rev-chip"
                data-rev={rev}
                data-status={status}>
            r{rev}
          </span>
        ))}
        {drafts.map((draft) => (
          <span key={draft.id}
                className="pages-panel__rev pages-panel__rev--draft"
                data-test-id="pages-draft-chip"
                data-draft-id={draft.id}
                data-base-rev={draft.baseRev}>
            {draft.title ?? draft.id.slice(0, 8)}
            <button type="button"
                    className="pages-panel__action"
                    data-test-id="pages-edit-button"
                    data-action="edit"
                    disabled={busy}
                    onClick={() => openForEdit(draft.id)}>
              edit
            </button>
            <button type="button"
                    className="pages-panel__action"
                    data-test-id="pages-publish-button"
                    data-action="publish"
                    disabled={busy}
                    onClick={() => publish.start!({ name: entity.name, draftId: draft.id })}>
              publish
            </button>
          </span>
        ))}
      </span>
      <button type="button"
              className="pages-panel__action"
              data-test-id="pages-draft-button"
              data-action="draft"
              disabled={busy}
              onClick={() => createDraft.start!({ name: entity.name })}>
        + draft
      </button>
      {publish.isError() && <span className="pages-panel__error">{publish.serverError.code}</span>}
      {publish.isSuccess() && !publish.serverData.ok && (
        <span className="pages-panel__error"
              data-publish-error={publish.serverData.code}>
          {publish.serverData.code}
        </span>
      )}
    </li>
  );
}

// a function DECLARATION, not an arrow in the module literal: the component carries its own name
function PagesPanel() {
  const pages = useServerAction({ token: listPagesToken, input: {} });
  const { canvasSlot = DEFAULT_CANVAS_SLOT, editingSlots = DEFAULT_EDITING_SLOTS } = useSettings<IPagesPanelSettings>();
  const layout = useDiOptional(DOCK_LAYOUT_TOKEN);
  const own = useComponent().reference;
  const tab = useDiOptional(DOCK_TAB_TOKEN);
  // an address-restored reference-tab carries a placeholder title — content names its own tab
  useEffect(() => tab?.rename('Pages'), [tab]);

  if (pages.isLoading()) return <div className="pages-panel pages-panel__loading">Loading pages…</div>;
  if (pages.isError()) {
    return <div className="pages-panel pages-panel__error">pages failed: {pages.serverError.code}</div>;
  }
  if (!pages.isSuccess()) return null;

  const result = pages.serverData;
  if (!result.ok) return <div className="pages-panel pages-panel__error">pages failed: {result.code}</div>;

  return (
    <div className="pages-panel">
      <div className="pages-panel__title">Pages</div>
      <ul className="pages-panel__list">
        {result.pages.map((entity) => <PageRow key={entity.name}
                                               entity={entity}
                                               canvasSlot={canvasSlot}
                                               editingSlots={editingSlots}
                                               layout={layout}
                                               own={own} />)}
      </ul>
    </div>
  );
}

export default defineComponentModule<IPagesPanelSettings>({
  Component: PagesPanel,
  defaultSettings() {
    return { canvasSlot: DEFAULT_CANVAS_SLOT, editingSlots: DEFAULT_EDITING_SLOTS };
  },
});
