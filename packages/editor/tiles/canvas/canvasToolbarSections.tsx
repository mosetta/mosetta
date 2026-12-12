// Version/publish status controls and clipboard/history/share buttons for the Canvas ActionBar.
import type { ReactElement } from 'react';
import type { INewDraftControl, IPublishControl, IUpdatesControl, TVersionBadge } from './canvasOverlayModel';
import {
  CopyIcon,
  CutIcon,
  LinkIcon,
  NewDraftIcon,
  OpenPreviewIcon,
  PasteIcon,
  PublishIcon,
  RedoIcon,
  UndoIcon,
} from './canvasToolbarIcons';

function VersionBadge({ version }: { readonly version: TVersionBadge | null }): ReactElement | null {
  if (!version) return null;
  if (version.kind === 'revision') {
    return (
      <span className="canvas-view__readonly"
            data-test-id="canvas-readonly-badge"
            data-tooltip="Make a draft of this revision to change it">
        {`${version.status ? `${version.status} ` : ''}r${version.rev} — read-only`}
      </span>
    );
  }
  return (
    <span className={`canvas-view__readonly canvas-view__readonly--draft${version.saving ? ' canvas-view__readonly--saving' : ''}`}
          data-test-id="canvas-draft-badge"
          data-saving={version.saving || undefined}
          data-tooltip={version.saving
            ? 'Saving your edits — a draft saves by itself'
            : 'A draft: your edits are saved by themselves; Publish makes it the page readers get'}>
      <span className="canvas-view__save-dot"
            aria-hidden="true" />
      <span className="canvas-view__draft-label">{`draft ${version.name} — ${version.saving ? 'saving…' : 'saved'}`}</span>
    </span>
  );
}

export function ToolbarStatusAndPublish({ version, newDraft, updates, publish }: {
  readonly version: TVersionBadge | null;
  readonly newDraft: INewDraftControl | null;
  readonly updates: IUpdatesControl | null;
  readonly publish: IPublishControl | null;
}): ReactElement {
  return (
    <>
      <VersionBadge version={version} />
      {newDraft ? (
        <button type="button"
                className="canvas-view__new-draft"
                data-test-id="canvas-new-draft-button"
                data-action="new-draft"
                disabled={newDraft.busy}
                data-tooltip="Make a draft of this revision to change it — it opens beside this one"
                onClick={newDraft.onNewDraft}>
          {NewDraftIcon}
          {newDraft.busy ? 'Making a draft…' : 'New draft'}
        </button>
      ) : null}
      {updates ? (
        <button type="button"
                className="canvas-view__updates"
                data-test-id="canvas-updates-button"
                data-action="updates"
                data-count={updates.count}
                data-tooltip="Some blocks of this page have newer versions — see what changed and update them"
                onClick={updates.onOpen}>
          {`↑ Updates\u00A0· ${updates.count}`}
        </button>
      ) : null}
      {publish ? (
        <button type="button"
                className="canvas-view__publish"
                data-test-id="canvas-publish-button"
                data-action="publish"
                disabled={publish.busy || publish.dirty}
                data-tooltip={publish.dirty
                  ? 'Wait a moment — the draft is being saved'
                  : 'Publish this draft — it becomes the live revision readers get'}
                onClick={publish.onPublish}>
          {PublishIcon}
          {publish.busy ? 'Publishing…' : 'Publish'}
        </button>
      ) : null}
    </>
  );
}

export function ToolbarEditAndShare({ canCut, canCopy, canPaste, canUndo, canRedo, previewHref, onShare, onCut, onCopy, onPaste, onUndo, onRedo }: {
  readonly canCut: boolean;
  readonly canCopy: boolean;
  readonly canPaste: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly previewHref: string;
  readonly onShare: () => void;
  readonly onCut: () => void;
  readonly onCopy: () => void;
  readonly onPaste: () => void;
  readonly onUndo: () => void;
  readonly onRedo: () => void;
}): ReactElement {
  return (
    <>
      <button type="button"
              className="canvas-view__action canvas-view__action--history canvas-view__action--right"
              data-test-id="canvas-cut-button"
              data-action="cut"
              data-tooltip="Cut the selection (Ctrl+X)"
              aria-label="Cut the selection"
              disabled={!canCut}
              onClick={onCut}>
        {CutIcon}
      </button>
      <button type="button"
              className="canvas-view__action canvas-view__action--history"
              data-test-id="canvas-copy-button"
              data-action="copy"
              data-tooltip="Copy the selection (Ctrl+C)"
              aria-label="Copy the selection"
              disabled={!canCopy}
              onClick={onCopy}>
        {CopyIcon}
      </button>
      <button type="button"
              className="canvas-view__action canvas-view__action--history"
              data-test-id="canvas-paste-button"
              data-action="paste"
              data-tooltip="Paste blocks (Ctrl+V)"
              aria-label="Paste blocks"
              disabled={!canPaste}
              onClick={onPaste}>
        {PasteIcon}
      </button>
      <button type="button"
              className="canvas-view__action canvas-view__action--history"
              data-test-id="canvas-undo-button"
              data-action="undo"
              data-tooltip="Undo (Ctrl+Z)"
              aria-label="Undo"
              disabled={!canUndo}
              onClick={onUndo}>
        {UndoIcon}
      </button>
      <button type="button"
              className="canvas-view__action canvas-view__action--history"
              data-test-id="canvas-redo-button"
              data-action="redo"
              data-tooltip="Redo (Ctrl+Shift+Z)"
              aria-label="Redo"
              disabled={!canRedo}
              onClick={onRedo}>
        {RedoIcon}
      </button>
      <span className="canvas-view__divider"
            aria-hidden="true" />
      <a className="canvas-view__action canvas-view__action--history"
         data-test-id="canvas-open-preview"
         data-action="open-preview"
         data-tooltip="Open this preview in a new tab — the page as it is here, without the editor"
         aria-label="Open the preview in a new tab"
         href={previewHref}
         target="_blank"
         rel="noreferrer">
        {OpenPreviewIcon}
      </a>
      <button type="button"
              className="canvas-view__action canvas-view__action--history"
              data-test-id="canvas-share-preview"
              data-action="share-preview"
              data-tooltip="Copy a link to this preview — anyone with it can open it, for a week, without signing in"
              aria-label="Copy a link to the preview"
              onClick={onShare}>
        {LinkIcon}
      </button>
    </>
  );
}
