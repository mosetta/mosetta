// Expanded revision and draft rows for a route item in PagesPanel.
import type { ReactElement, ReactNode } from 'react';
import type { IPageDraftListItem, IPageListEntry } from '../content/contentCommon';
import { LOCKED_TOOLTIP, PagesPanelModel } from './pagesPanelModel';
import type { IEntityWords, IRevisionEntry } from './pagesPanelModel';
import type { IDocOpener } from './pagesPanelOpener';
import { DeleteIcon, NewDraftIcon, OpenOutIcon, PublishIcon } from './pagesPanelIcons';
import { ActionIcon, RouteButton } from './pagesPanelPrimitives';

export interface IRouteExpanderProps {
  readonly words: IEntityWords;
  readonly entity: IPageListEntry;
  readonly pattern: string;
  readonly revisions: readonly IRevisionEntry[];
  readonly drafts: readonly IPageDraftListItem[];
  readonly live: number | null;
  readonly locked: boolean;
  readonly tree: boolean;
  readonly depth: number;
  readonly busy: boolean;
  readonly deleteArmed: string | null;
  readonly publishError: string | null;
  readonly publishDataError: string | null;
  readonly opener: IDocOpener;
  readonly onCloneRev: (rev: number) => void;
  readonly onCloneDraft: (draftId: string) => void;
  readonly onPublishDraft: (draft: IPageDraftListItem) => void;
  readonly onDiscardClick: (draftId: string) => void;
  readonly onDeletePage: () => void;
  readonly managedControls?: ReactNode;
}

function RevisionRow({ rev, status, entity, pattern, words, locked, tree, busy, opener, onCloneRev }: {
  readonly rev: number;
  readonly status: string;
  readonly entity: IPageListEntry;
  readonly pattern: string;
  readonly words: IEntityWords;
  readonly locked: boolean;
  readonly tree: boolean;
  readonly busy: boolean;
  readonly opener: IDocOpener;
  readonly onCloneRev: (rev: number) => void;
}): ReactElement {
  const revName = entity.meta.names?.[String(rev)];
  return (
    <div className={`pages-panel__row pages-panel__publish-row pages-panel__publish-row--${status}`}
         data-test-id="pages-publish-row"
         data-rev={rev}
         data-status={status}>
      <button type="button"
              className="pages-panel__row-open"
              data-action="open"
              data-tooltip={status === 'published'
                ? `Open r${rev}, the live revision, in a canvas — read-only (make a new draft from it to change it)`
                : `Open r${rev}, an earlier revision, in a canvas — read-only (make a new draft from it to bring it back)`}
              onClick={() => opener.openRevision(entity.name, rev)}>
        <span className={`pages-panel__tag pages-panel__tag--${status}`}>r{rev}</span>
        {revName ? (
          <span className="pages-panel__row-name"
                data-test-id="pages-revision-name">{revName}</span>
        ) : null}
        <span className="pages-panel__row-note">{status}</span>
      </button>
      <span className="pages-panel__row-actions"
            data-test-id="pages-row-actions">
        {locked || !tree ? null : (
          <RouteButton testId="pages-row-actions-duplicate"
                       action="duplicate"
                       tooltip={`Clone r${rev} into a new draft — it opens in a canvas for editing`}
                       disabled={busy}
                       icon={NewDraftIcon}
                       onClick={() => onCloneRev(rev)}>
            Clone
          </RouteButton>
        )}
        {tree ? (
          <RouteButton testId="pages-row-actions-open-new"
                       action="open-new"
                       tooltip={`Open r${rev} in a new tab, as a preview`}
                       href={PagesPanelModel.previewHrefOf({ kind: words.kind, pattern, name: entity.name, token: `r${rev}` })}
                       icon={OpenOutIcon}>
            Open
          </RouteButton>
        ) : null}
        {locked || tree ? null : (
          <ActionIcon testId="pages-row-actions-duplicate"
                      action="duplicate"
                      label={`New draft from r${rev}`}
                      tooltip={`New draft from r${rev} — it opens in a canvas for editing`}
                      disabled={busy}
                      onClick={() => onCloneRev(rev)}>
            {NewDraftIcon}
          </ActionIcon>
        )}
      </span>
    </div>
  );
}

function DraftRowActions({ draft, entityName, pattern, label, words, live, tree, busy, armed, onCloneDraft, onPublishDraft, onDiscardClick }: {
  readonly draft: IPageDraftListItem;
  readonly entityName: string;
  readonly pattern: string;
  readonly label: string;
  readonly words: IEntityWords;
  readonly live: number | null;
  readonly tree: boolean;
  readonly busy: boolean;
  readonly armed: boolean;
  readonly onCloneDraft: (draftId: string) => void;
  readonly onPublishDraft: (draft: IPageDraftListItem) => void;
  readonly onDiscardClick: (draftId: string) => void;
}): ReactElement {
  return (
    <span className="pages-panel__row-actions"
          data-test-id="pages-row-actions">
      {tree ? (
        <>
          <RouteButton testId="pages-row-actions-duplicate"
                       action="duplicate"
                       tooltip="Clone this draft — a copy appears in this list"
                       disabled={busy}
                       icon={NewDraftIcon}
                       onClick={() => onCloneDraft(draft.id)}>
            Clone
          </RouteButton>
          <RouteButton testId="pages-row-actions-open-new"
                       action="open-new"
                       tooltip={`Open the draft ${label} in a new tab, as a preview`}
                       href={PagesPanelModel.previewHrefOf({ kind: words.kind, pattern, name: entityName, token: draft.id })}
                       icon={OpenOutIcon}>
            Open
          </RouteButton>
        </>
      ) : (
        <ActionIcon testId="pages-row-actions-duplicate"
                    action="duplicate"
                    label="New draft from this draft"
                    tooltip="New draft from this draft — a copy appears in this list"
                    disabled={busy}
                    onClick={() => onCloneDraft(draft.id)}>
          {NewDraftIcon}
        </ActionIcon>
      )}
      <ActionIcon testId="pages-row-actions-publish"
                  action="publish"
                  label="Publish this draft"
                  tooltip={live !== null
                    ? `Publish this draft — it becomes the live revision in place of r${live}`
                    : 'Publish this draft — it becomes the live revision'}
                  disabled={busy}
                  onClick={() => onPublishDraft(draft)}>
        {PublishIcon}
      </ActionIcon>
      <ActionIcon testId="pages-row-actions-delete"
                  action="delete"
                  label="Discard this draft"
                  tooltip={armed
                    ? 'Click again to discard this draft for good'
                    : 'Discard this draft — a second click confirms'}
                  disabled={busy}
                  onClick={() => onDiscardClick(draft.id)}>
        {armed
          ? <span className="pages-panel__confirm"
                  aria-hidden="true">?</span>
          : DeleteIcon}
      </ActionIcon>
    </span>
  );
}

function DraftRow({ draft, entity, pattern, words, live, tree, busy, armed, opener, onCloneDraft, onPublishDraft, onDiscardClick }: {
  readonly draft: IPageDraftListItem;
  readonly entity: IPageListEntry;
  readonly pattern: string;
  readonly words: IEntityWords;
  readonly live: number | null;
  readonly tree: boolean;
  readonly busy: boolean;
  readonly armed: boolean;
  readonly opener: IDocOpener;
  readonly onCloneDraft: (draftId: string) => void;
  readonly onPublishDraft: (draft: IPageDraftListItem) => void;
  readonly onDiscardClick: (draftId: string) => void;
}): ReactElement {
  const label = PagesPanelModel.draftLabel(draft);
  return (
    <div className="pages-panel__row pages-panel__draft-row"
         data-test-id="pages-draft-row"
         data-draft-id={draft.id}
         data-base-rev={draft.baseRev}>
      <button type="button"
              className="pages-panel__row-open"
              data-action="open"
              data-tooltip={`Open the draft ${label} in a canvas, for editing`}
              onClick={() => opener.openDraft(entity.name, draft.id)}>
        <span className="pages-panel__tag pages-panel__tag--draft">{label}</span>
        {draft.baseRev != null ? <span className="pages-panel__row-note">from r{draft.baseRev}</span> : null}
        {draft.pattern !== null && draft.pattern !== pattern ? (
          <span className="pages-panel__row-note pages-panel__row-note--moved"
                data-tooltip={`Publishing this draft moves the page to ${draft.pattern}`}>
            → {draft.pattern}
          </span>
        ) : null}
      </button>
      <DraftRowActions draft={draft}
                       entityName={entity.name}
                       pattern={pattern}
                       label={label}
                       words={words}
                       live={live}
                       tree={tree}
                       busy={busy}
                       armed={armed}
                       onCloneDraft={onCloneDraft}
                       onPublishDraft={onPublishDraft}
                       onDiscardClick={onDiscardClick} />
    </div>
  );
}

export function RouteExpander(props: IRouteExpanderProps): ReactElement {
  const { words, entity, pattern, revisions, drafts, live, locked, tree, depth, busy, deleteArmed, publishError, publishDataError, opener, onCloneRev, onCloneDraft, onPublishDraft, onDiscardClick, onDeletePage } = props;
  return (
    <div className={`pages-panel__expander${tree ? ' pages-panel__expander--nested' : ''}`}
         style={tree ? {
           marginLeft: `calc(${4 + (depth + 1) * 18}px + var(--mosetta-wb-icon-box) / 2)`,
           paddingLeft: 'calc(var(--mosetta-wb-icon-box) / 2 + 4px)',
         } : undefined}
         data-test-id="pages-expander">
      {revisions.map(({ rev, status }) => (
        <RevisionRow key={`r${rev}`}
                     rev={rev}
                     status={status}
                     entity={entity}
                     pattern={pattern}
                     words={words}
                     locked={locked}
                     tree={tree}
                     busy={busy}
                     opener={opener}
                     onCloneRev={onCloneRev} />
      ))}
      {drafts.map((draft) => (
        <DraftRow key={draft.id}
                  draft={draft}
                  entity={entity}
                  pattern={pattern}
                  words={words}
                  live={live}
                  tree={tree}
                  busy={busy}
                  armed={deleteArmed === draft.id}
                  opener={opener}
                  onCloneDraft={onCloneDraft}
                  onPublishDraft={onPublishDraft}
                  onDiscardClick={onDiscardClick} />
      ))}
      {props.managedControls ?? (tree && !locked ? null : (
        <div className="pages-panel__row pages-panel__page-row"
             data-test-id="pages-page-row">
          <span className="pages-panel__row-label">
            {locked
              ? <span className="pages-panel__row-note"
                      data-tooltip={LOCKED_TOOLTIP}>the platform's page — updates with the platform</span>
              : <span className="pages-panel__row-note">whole {words.noun}</span>}
          </span>
          {locked ? null : (
            <span className="pages-panel__row-actions"
                  data-test-id="pages-row-actions">
              <ActionIcon testId="pages-row-actions-delete-page"
                          action="delete-page"
                          label={`Delete this ${words.noun}`}
                          tooltip={`Delete the whole ${words.noun} with every revision and draft — asks to confirm first`}
                          disabled={busy}
                          onClick={onDeletePage}>
                {DeleteIcon}
              </ActionIcon>
            </span>
          )}
        </div>
      ))}
      {publishError && <div className="pages-panel__error">{publishError}</div>}
      {publishDataError && (
        <div className="pages-panel__error"
             data-publish-error={publishDataError}>
          {publishDataError}
        </div>
      )}
    </div>
  );
}
