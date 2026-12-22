import { useRef, useState } from 'react';
import type { DragEvent, ReactElement } from 'react';
import { acceptedTypes, mediaKindOf } from '@mosetta/content/media';
import type { TMediaKind } from '@mosetta/content/media';
import { Errors } from '@mosetta/core';
import type { IMediaUpload } from '@mosetta/react/editor';
import { Modal } from '@mosetta/ui';
import type { IMediaItem } from './mediaModel';
import { UploadDropzone, UploadEditorSection } from './mediaUploadParts';
import { performUpload, usePasteListener, useUploadModalState, writeAutoPref } from './useUploadModalState';
import type { IUploadModalState } from './useUploadModalState';

export interface IMediaUploadModalProps {
  readonly open: boolean;
  readonly uploader: IMediaUpload;
  readonly kind?: TMediaKind;
  readonly scopeClassName?: string;
  readonly onClose: () => void;
  readonly onUseExisting: (item: IMediaItem) => void;
  readonly onUploaded: (reference: string, item: IMediaItem | null) => void;
}

function UploadFooter({ canSubmit, busy, progress, onClose, onSubmit }: {
  readonly canSubmit: boolean;
  readonly busy: boolean;
  readonly progress: number | null;
  readonly onClose: () => void;
  readonly onSubmit: () => void;
}): ReactElement {
  return (
    <div className="wb-form-footer mp-footer">
      <button type="button"
              className="wb-button mp-btn"
              data-test-id="media-upload-cancel"
              disabled={busy}
              onClick={onClose}>
        Cancel
      </button>
      <button type="button"
              className="wb-button wb-button--main wb-form-footer__primary mp-btn mp-btn--primary"
              data-test-id="media-upload-submit"
              disabled={!canSubmit || busy}
              onClick={onSubmit}>
        {busy && progress !== null ? `Uploading… ${Math.round(progress * 100)}%` : 'Upload'}
      </button>
    </div>
  );
}

function UploadModalContent({ state, busy, dragging, onDragOver, onDragLeave, onDrop, onChoose, onUseExisting }: {
  readonly state: IUploadModalState;
  readonly busy: boolean;
  readonly dragging: boolean;
  readonly onDragOver: (event: DragEvent<HTMLDivElement>) => void;
  readonly onDragLeave: () => void;
  readonly onDrop: (event: DragEvent<HTMLDivElement>) => void;
  readonly onChoose: () => void;
  readonly onUseExisting: (item: IMediaItem) => void;
}): ReactElement {
  if (!state.file) {
    return (
      <UploadDropzone dragging={dragging}
                      onDragOver={onDragOver}
                      onDragLeave={onDragLeave}
                      onDrop={onDrop}
                      onChoose={onChoose} />
    );
  }
  const activeFile = state.file;
  const isImage = mediaKindOf(activeFile.type) === 'image';
  return (
    <UploadEditorSection file={activeFile}
                         isImage={isImage}
                         previewUrl={state.previewUrl}
                         dims={state.dims}
                         preset={state.preset}
                         cropRect={state.cropRect}
                         duplicate={state.duplicate}
                         ignoreDuplicate={state.ignoreDuplicate}
                         busy={busy}
                         aiAvailable={state.aiAvailable}
                         aiAuto={state.aiAuto}
                         aiBusy={state.aiBusy}
                         aiNotice={state.aiNotice}
                         title={state.title}
                         description={state.description}
                         onUseExisting={onUseExisting}
                         onIgnoreDuplicate={() => state.setIgnoreDuplicate(true)}
                         onPresetChange={(p, r) => {
                           state.setPreset(p);
                           state.setCropRect(r);
                         }}
                         onRectChange={state.setCropRect}
                         onReplaceFile={onChoose}
                         onAiDescribe={() => void state.runAiDescribe(activeFile, state.cropRect, state.dims)}
                         onAiAutoChange={(enabled) => {
                           state.setAiAuto(enabled);
                           writeAutoPref(enabled);
                         }}
                         onTitleChange={state.setTitle}
                         onDescriptionChange={state.setDescription} />
  );
}

export function MediaUploadModal({
  open, uploader, kind, scopeClassName, onClose, onUseExisting, onUploaded,
}: IMediaUploadModalProps): ReactElement | null {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const state = useUploadModalState(open, kind);
  const busy = progress !== null;

  usePasteListener(open, busy, state.selectFile);
  if (!open) return null;

  const accept = kind ? acceptedTypes(kind) : [acceptedTypes('image'), acceptedTypes('video')].join(',');

  function onDrop(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    setDragging(false);
    if (!busy && event.dataTransfer.files?.[0]) state.selectFile(event.dataTransfer.files[0]);
  }

  async function handleUpload(): Promise<void> {
    if (!state.file || busy) return;
    state.setProblem('');
    setProgress(0);
    try {
      const result = await performUpload({
        file: state.file, cropRect: state.cropRect, dims: state.dims,
        title: state.title, description: state.description, uploader, onProgress: setProgress,
      });
      onUploaded(result.reference, result.item);
    } catch (error) {
      state.setProblem(Errors.toError(error).message);
    } finally {
      setProgress(null);
    }
  }

  return (
    <Modal open
           className="wb-media-upload-modal"
           scopeClassName={scopeClassName}
           title="Upload media"
           testId="media-upload-modal"
           onClose={onClose}
           closeDisabled={busy}>
      <div className="wb-media-upload">
        <input hidden
               ref={inputRef}
               type="file"
               data-test-id="media-file"
               accept={accept}
               onChange={(event) => {
                 const picked = event.target.files?.[0];
                 if (inputRef.current) inputRef.current.value = '';
                 if (picked) state.selectFile(picked);
               }} />
        <UploadModalContent state={state}
                            busy={busy}
                            dragging={dragging}
                            onDragOver={(event) => {
                              event.preventDefault();
                              setDragging(true);
                            }}
                            onDragLeave={() => setDragging(false)}
                            onDrop={onDrop}
                            onChoose={() => inputRef.current?.click()}
                            onUseExisting={onUseExisting} />
        {state.problem && <div className="wb-problem mp-problem"
                               role="alert">{state.problem}</div>}
        <UploadFooter canSubmit={Boolean(state.file)}
                      busy={busy}
                      progress={progress}
                      onClose={onClose}
                      onSubmit={() => void handleUpload()} />
      </div>
    </Modal>
  );
}
