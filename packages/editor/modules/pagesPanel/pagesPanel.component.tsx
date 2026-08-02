import { defineComponentModule } from '@distrojs/react';
import { useServerAction } from '@distrojs/react/server-action';
import './pagesPanel.css';
import { useEffect } from 'react';
import { EServerActionStart } from '@distrojs/server-action/client';
import { IContentEntity } from '@distrojs/content';
import { createPageDraftToken, listPagesToken, loadPageToken, publishPageToken } from '../content/contentCommon';
import { useEditingSession } from '../content/useEditingSession';

// The pages panel: revisioned pages of the connected provider with draft/publish controls —
// the first genuine consumer of the client slice's MUTATION path: both mutations invalidate
// the 'pages' tag, so the visible list refetches by itself (stale-while-refetch, no spinner blink).
function PageRow({ entity }: { entity: IContentEntity }) {
  const createDraft = useServerAction({ token: createPageDraftToken, start: EServerActionStart.START_MANUAL });
  const publish = useServerAction({ token: publishPageToken, start: EServerActionStart.START_MANUAL });
  const load = useServerAction({ token: loadPageToken, start: EServerActionStart.START_MANUAL });
  const { session } = useEditingSession();
  const busy = createDraft.isLoading() || publish.isLoading();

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
        data-page={entity.name}>
      <span className="pages-panel__name">{entity.name}</span>
      <span className="pages-panel__revisions">
        {revisions.map(({ rev, status }) => (
          <span key={rev}
                className={`pages-panel__rev pages-panel__rev--${status}`}
                data-rev={rev}
                data-status={status}>
            r{rev}
            {status === 'draft' && (
              <>
                <button type="button"
                        className="pages-panel__action"
                        data-action="edit"
                        disabled={busy}
                        onClick={() => load.start!({ name: entity.name, rev })}>
                  edit
                </button>
                <button type="button"
                        className="pages-panel__action"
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

export default defineComponentModule({
  Component: () => {
    const pages = useServerAction({ token: listPagesToken, input: {} });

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
                                                 entity={entity} />)}
        </ul>
      </div>
    );
  },
  defaultSettings() {
    return {};
  },
});
