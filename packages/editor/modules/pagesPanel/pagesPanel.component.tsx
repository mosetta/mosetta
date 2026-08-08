import { defineComponentModule } from '@distrojs/react';
import { windowEvents } from '@distrojs/runtime/dom';
import { useServerAction } from '@distrojs/react/server-action';
import { useSettings } from '@distrojs/react';
import './pagesPanel.css';
import { useEffect } from 'react';
import { EServerActionStart } from '@distrojs/server-action/client';
import { IContentEntity } from '@distrojs/content';
import { createPageDraftToken, listPagesToken, loadPageToken, publishPageToken } from '../content/contentCommon';
import { useEditingSession } from '../content/useEditingSession';

// The dock's "bring this panel forward" event — spelled out rather than imported: the dock is a
// block of another system (@distrojs/ui-kit-react) and the editor does not depend on it.
const DOCK_FOCUS_EVENT = 'distrojs-ui:dock-focus';
const DEFAULT_CANVAS_SLOT = 'canvas';

interface IPagesPanelSettings {
  /**
   * Dock panel that holds the preview — opening a draft for editing brings it forward. Optional
   * with a default: settings are copied into a node when it is INSERTED and never merged at
   * runtime, so a page composed before this setting existed carries no value for it.
   */
  readonly canvasSlot?: string;
}

// The pages panel: revisioned pages of the connected provider with draft/publish controls —
// the first genuine consumer of the client slice's MUTATION path: both mutations invalidate
// the 'pages' tag, so the visible list refetches by itself (stale-while-refetch, no spinner blink).
function PageRow({ entity, canvasSlot }: { entity: IContentEntity; canvasSlot: string }) {
  const createDraft = useServerAction({ token: createPageDraftToken, start: EServerActionStart.START_MANUAL });
  const publish = useServerAction({ token: publishPageToken, start: EServerActionStart.START_MANUAL });
  const load = useServerAction({ token: loadPageToken, start: EServerActionStart.START_MANUAL });
  const { session } = useEditingSession();
  const busy = createDraft.isLoading() || publish.isLoading();

  /**
   * "edit" has to work every time it is pressed, and pressing it means "show me this draft" — so
   * the preview panel comes forward too. Without that, editing a revision that is ALREADY open
   * with the canvas panel closed looked like a dead button: the load is answered from cache, the
   * session already holds that page, and nothing on screen moved.
   */
  const openForEdit = (rev: number): void => {
    const open = session.snapshot();
    const loaded = load.isSuccess() && load.serverData.ok ? load.serverData.page : null;
    if (open.pageName !== entity.name || open.rev !== rev) {
      // a cached answer will not re-run the effect below — open it here instead of waiting
      if (loaded && loaded.name === entity.name && loaded.rev === rev) {
        session.openPage(loaded.name, loaded.rev, loaded.doc);
      } else {
        load.start!({ name: entity.name, rev });
      }
    }
    windowEvents.emit(DOCK_FOCUS_EVENT, { slot: canvasSlot });
  };

  // stage 5: editing opens THROUGH the session — an explicit "edit" on a draft rev loads its doc,
  // and a freshly created draft opens itself (createPageDraft returns { rev, page })
  useEffect(() => {
    if (load.isSuccess() && load.serverData.ok) {
      const { page } = load.serverData;
      session.openPage(page.name, page.rev, page.doc);
    }
  }, [load, session]);
  useEffect(() => {
    if (createDraft.isSuccess() && createDraft.serverData.ok) {
      session.openPage(entity.name, createDraft.serverData.rev, createDraft.serverData.page);
    }
  }, [createDraft, session, entity.name]);

  const revisions = Object.entries(entity.meta.versions)
    .map(([rev, status]) => ({ rev: Number(rev), status }))
    .sort((a, b) => a.rev - b.rev);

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
            {status === 'draft' && (
              <>
                <button type="button"
                        className="pages-panel__action"
                        data-test-id="pages-edit-button"
                        data-action="edit"
                        disabled={busy}
                        onClick={() => openForEdit(rev)}>
                  edit
                </button>
                <button type="button"
                        className="pages-panel__action"
                        data-test-id="pages-publish-button"
                        data-action="publish"
                        disabled={busy}
                        onClick={() => publish.start!({ name: entity.name, rev })}>
                  publish
                </button>
              </>
            )}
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
  const { canvasSlot = DEFAULT_CANVAS_SLOT } = useSettings<IPagesPanelSettings>();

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
                                               canvasSlot={canvasSlot} />)}
      </ul>
    </div>
  );
}

export default defineComponentModule<IPagesPanelSettings>({
  Component: PagesPanel,
  defaultSettings() {
    return { canvasSlot: DEFAULT_CANVAS_SLOT };
  },
});
