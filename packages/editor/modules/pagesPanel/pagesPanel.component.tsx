import { defineComponentModule } from '@distrojs/react';
import { windowEvents } from '@distrojs/runtime/dom';
import { useServerAction } from '@distrojs/react/server-action';
import { useDiOptional, useSettings } from '@distrojs/react';
import { DockLayout, DOCK_LAYOUT_TOKEN } from '@distrojs/ui';
import './pagesPanel.css';
import { useEffect } from 'react';
import { EServerActionStart } from '@distrojs/server-action/client';
import { IContentEntity } from '@distrojs/content';
import { createPageDraftToken, listPagesToken, loadPageDraftToken, publishPageToken } from '../content/contentCommon';
import { useEditingSession } from '../content/useEditingSession';

// The dock's "arrange this working set" event — spelled out rather than imported: the dock is a
// block of another system (@distrojs/ui-kit-react) and the editor does not depend on it.
const DOCK_ARRANGE_EVENT = 'distrojs-ui:dock-arrange';
const DEFAULT_CANVAS_SLOT = 'canvas';
const DEFAULT_EDITING_SLOTS = ['tree', 'palette', 'settings'];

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
}

function PageRow({ entity, canvasSlot, editingSlots, layout }: IPageRowProps) {
  const createDraft = useServerAction({ token: createPageDraftToken, start: EServerActionStart.START_MANUAL });
  const publish = useServerAction({ token: publishPageToken, start: EServerActionStart.START_MANUAL });
  const load = useServerAction({ token: loadPageDraftToken, start: EServerActionStart.START_MANUAL });
  const { session } = useEditingSession();
  const busy = createDraft.isLoading() || publish.isLoading();

  /**
   * Editing means "show me this draft in a workbench shaped for editing": a tab ALREADY showing
   * this draft is found first (canvas tabs report their draft in the tab meta) and activated;
   * then the dock is asked to ARRANGE the working set — the canvas found (or created beside the
   * widest column) and active, the companions found or laid out in their columns. The layout
   * manager is optional (useDiOptional): outside a contract-aware dock the window event still
   * carries the arrangement request.
   */
  const requestEditingLayout = (draftId: string): void => {
    const openTab = layout?.tabs().find((tab) => tab.meta.editingDraftId === draftId);
    if (openTab) layout!.activate(openTab.id);
    if (layout) layout.arrange(canvasSlot, editingSlots);
    else windowEvents.emit(DOCK_ARRANGE_EVENT, { primary: canvasSlot, companions: editingSlots });
  };
  const openForEdit = (draftId: string): void => {
    const open = session.snapshot();
    const loaded = load.isSuccess() && load.serverData.ok ? load.serverData.draft : null;
    if (open.pageName !== entity.name || open.draftId !== draftId) {
      // a cached answer will not re-run the effect below — open it here instead of waiting
      if (loaded && loaded.name === entity.name && loaded.id === draftId) {
        session.openPage(loaded.name, loaded.id, loaded.doc);
      } else {
        load.start!({ name: entity.name, draftId });
      }
    }
    requestEditingLayout(draftId);
  };

  // editing opens THROUGH the session — an explicit "edit" on a draft loads its doc,
  // and a freshly created draft opens itself (createPageDraft returns { draftId, page });
  // a fresh draft is the START of editing, so it asks for the editing arrangement too
  useEffect(() => {
    if (load.isSuccess() && load.serverData.ok) {
      const { draft } = load.serverData;
      session.openPage(draft.name, draft.id, draft.doc);
    }
  }, [load, session]);
  useEffect(() => {
    if (createDraft.isSuccess() && createDraft.serverData.ok) {
      session.openPage(entity.name, createDraft.serverData.draftId, createDraft.serverData.page);
      if (layout) layout.arrange(canvasSlot, editingSlots);
      else windowEvents.emit(DOCK_ARRANGE_EVENT, { primary: canvasSlot, companions: editingSlots });
    }
  }, [createDraft, session, entity.name, canvasSlot, editingSlots, layout]);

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
                                               layout={layout} />)}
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
