import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { Errors } from '@mosetta/core';
import { Link } from '@mosetta/react';
import { Composer, ConfirmDialog, Modal } from '@mosetta/ui';
import { MediaPickerConflictError } from './errors';
import { MediaCatalog, MediaLibraryClient } from './mediaModel';
import type { IMediaItem, IMediaUsage } from './mediaModel';
import { MediaPreview } from './mediaPreview';

export interface IMediaDetailModalProps {
  readonly item: IMediaItem;
  readonly scopeClassName?: string;
  readonly usageHref?: (usage: IMediaUsage) => string;
  readonly onClose: () => void;
  readonly onUpdated: (next: IMediaItem) => void;
  readonly onDeleted: (resourceId: string) => void;
}

function MediaDetailMeta({ item, copied, onCopy }: {
  readonly item: IMediaItem;
  readonly copied: boolean;
  readonly onCopy: () => void;
}): ReactElement {
  const dimensions = MediaCatalog.dimensionsLabel(item);
  return (
    <div className="wb-media-detail__meta">
      <span className="wb-media__filename">{item.originalName}</span>
      <div className="wb-actions mp-actions">
        <span className="wb-note mp-meta">{MediaCatalog.summary(item)}</span>
        {dimensions && (
          <span className="wb-pill mp-pill"
                data-test-id="media-detail-dims">
            {dimensions}
          </span>
        )}
        <span className={item.published ? 'wb-pill wb-pill--on mp-pill mp-pill--on' : 'wb-pill mp-pill'}>
          {item.published ? 'Published' : 'Private'}
        </span>
        <button type="button"
                className="wb-button mp-btn"
                data-test-id="media-copy-url"
                onClick={onCopy}>
          {copied ? 'Copied URL' : 'Copy URL'}
        </button>
      </div>
    </div>
  );
}

function MediaUsageSection({ item, usageHref }: {
  readonly item: IMediaItem;
  readonly usageHref?: (usage: IMediaUsage) => string;
}): ReactElement {
  return (
    <section className="wb-media-detail__usages">
      <h3 className="wb-panel__title mp-subheading">Where this file appears</h3>
      <p className="wb-panel__lead mp-meta">
        {item.inUse
          ? 'Remove active references before deleting this file. Only locations you can access are shown.'
          : 'No active references.'}
      </p>
      {item.usages.map((usage) => {
        const label = `${usage.kind === 'pages' ? 'Page' : 'Prefab'}\u00a0· ${usage.key}`;
        const statusLabel = usage.draft ? (usage.published ? 'Published and draft' : 'Draft') : 'Published';
        const key = `${usage.kind}/${usage.key}`;
        if (usageHref) {
          return (
            <Link key={key}
                  href={usageHref(usage)}
                  className="wb-media__usage"
                  data-test-id="media-usage">
              <span>{label}</span>
              <span className="wb-pill mp-pill">{statusLabel}</span>
            </Link>
          );
        }
        return (
          <div key={key}
               className="wb-media__usage"
               data-test-id="media-usage">
            <span>{label}</span>
            <span className="wb-pill mp-pill">{statusLabel}</span>
          </div>
        );
      })}
    </section>
  );
}

function MediaDetailFormFields({ title, description, busy, onTitle, onDescription }: {
  readonly title: string;
  readonly description: string;
  readonly busy: boolean;
  readonly onTitle: (value: string) => void;
  readonly onDescription: (value: string) => void;
}): ReactElement {
  return (
    <>
      <label className="wb-media__field">
        Title
        <input className="wb-input mp-input"
               data-test-id="media-title"
               required
               value={title}
               disabled={busy}
               maxLength={200}
               onChange={(event) => onTitle(event.target.value)} />
      </label>
      <div className="wb-media__field"
           role="group"
           aria-labelledby="media-modal-desc-label">
        <span id="media-modal-desc-label">Description</span>
        <Composer size="roomy"
                  maxLength={2000}
                  rows={3}
                  value={description}
                  disabled={busy}
                  onChange={onDescription}
                  testId="media-description" />
      </div>
    </>
  );
}

function useMediaDetailState(
  initial: IMediaItem,
  callbacks: { onClose: () => void; onUpdated: (next: IMediaItem) => void; onDeleted: (resourceId: string) => void },
) {
  const [item, setItem] = useState(initial);
  const [title, setTitle] = useState(initial.title);
  const [description, setDescription] = useState(initial.description);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setItem(initial);
    setTitle(initial.title);
    setDescription(initial.description);
    setConfirm(false);
    setProblem('');
    setSaved(false);
    setCopied(false);
  }, [initial]);

  async function copyUrl(): Promise<void> {
    try {
      await navigator.clipboard?.writeText(item.publicUrl ?? item.reference);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // safe: clipboard permission denial should not fail the modal
    }
  }

  async function submit(action: 'edit' | 'delete'): Promise<void> {
    if (busy || (action === 'delete' && item.inUse)) return;
    setBusy(true);
    setProblem('');
    setSaved(false);
    try {
      if (action === 'delete') {
        await MediaLibraryClient.change(item, { action });
        callbacks.onDeleted(item.resourceId);
        callbacks.onClose();
      } else {
        const metadata = { title: title.trim(), description: description.trim() };
        await MediaLibraryClient.change(item, { action, metadata });
        const next = { ...item, ...metadata };
        setItem(next);
        setTitle(metadata.title);
        setDescription(metadata.description);
        setSaved(true);
        callbacks.onUpdated(next);
      }
    } catch (error) {
      if (action === 'delete' && error instanceof MediaPickerConflictError) {
        const next = { ...item, inUse: true, usages: error.details?.usages as readonly IMediaUsage[] };
        setItem(next);
        callbacks.onUpdated(next);
        setConfirm(false);
      }
      setProblem(Errors.toError(error).message);
    } finally {
      setBusy(false);
    }
  }

  return {
    item, title, setTitle, description, setDescription, confirm, setConfirm,
    busy, problem, setProblem, saved, copied, copyUrl, submit,
  };
}

export function MediaDetailModal({
  item: initial,
  scopeClassName,
  usageHref,
  onClose,
  onUpdated,
  onDeleted,
}: IMediaDetailModalProps): ReactElement {
  const state = useMediaDetailState(initial, { onClose, onUpdated, onDeleted });
  const dirty = state.title.trim() !== state.item.title || state.description !== state.item.description;

  return (
    <>
      <Modal open
             className="wb-media-detail-modal"
             scopeClassName={scopeClassName}
             title={state.item.title}
             testId="media-detail-modal"
             onClose={onClose}
             closeDisabled={state.busy}>
        <div className="wb-media-detail">
          <form className="wb-media-detail__form"
                aria-busy={state.busy}
                onSubmit={(event) => {
                  event.preventDefault();
                  if (dirty && state.title.trim()) void state.submit('edit');
                }}>
            <MediaPreview item={state.item}
                          large />
            <MediaDetailMeta item={state.item}
                             copied={state.copied}
                             onCopy={() => void state.copyUrl()} />
            <MediaDetailFormFields title={state.title}
                                   description={state.description}
                                   busy={state.busy}
                                   onTitle={state.setTitle}
                                   onDescription={state.setDescription} />
            {state.problem && !state.confirm && (
              <div className="wb-problem mp-problem"
                   role="alert">{state.problem}</div>
            )}
            {state.saved && !dirty && <span role="status">Saved. All links still point to this file.</span>}
            <div className="wb-form-footer mp-footer">
              <button type="button"
                      className="wb-button wb-button--danger-muted mp-btn mp-btn--danger"
                      data-test-id="media-delete"
                      disabled={state.item.inUse || state.busy}
                      onClick={() => {
                        state.setConfirm(true);
                        state.setProblem('');
                      }}>
                Delete file
              </button>
              <button type="submit"
                      className="wb-button wb-button--main wb-form-footer__primary mp-btn mp-btn--primary"
                      data-test-id="media-save"
                      disabled={!dirty || !state.title.trim() || state.busy}>
                Save changes
              </button>
            </div>
          </form>
          <MediaUsageSection item={state.item}
                             usageHref={usageHref} />
        </div>
      </Modal>
      <ConfirmDialog open={state.confirm}
                     scopeClassName={scopeClassName}
                     testId="media-delete-dialog"
                     title={`Delete “${state.item.title}”?`}
                     description={MediaCatalog.deleteWarning(state.item)}
                     confirmLabel="Delete file"
                     busy={state.busy}
                     error={state.problem}
                     onCancel={() => {
                       state.setConfirm(false);
                       state.setProblem('');
                     }}
                     onConfirm={() => void state.submit('delete')} />
    </>
  );
}
