import type { DragEvent, ReactElement } from 'react';
import { Composer } from '@mosetta/ui';
import { MediaCropEditor } from './mediaCropEditor';
import type { ICropRect, IMediaFileDimensions, TCropPresetId } from './mediaImageProcessor';
import type { IMediaItem } from './mediaModel';

export function DuplicateBanner({ duplicate, busy, onUseExisting, onCopy }: {
  readonly duplicate: IMediaItem;
  readonly busy: boolean;
  readonly onUseExisting: () => void;
  readonly onCopy: () => void;
}): ReactElement {
  return (
    <div className="wb-media-duplicate"
         data-test-id="media-duplicate-banner"
         role="status">
      <div>
        <strong>This file is already in your library</strong>
        <p className="wb-card__meta mp-meta">{duplicate.title} ({duplicate.originalName})</p>
      </div>
      <div className="wb-actions mp-actions">
        <button type="button"
                className="wb-button wb-button--main mp-btn mp-btn--primary"
                data-test-id="media-use-existing"
                disabled={busy}
                onClick={onUseExisting}>
          Use existing
        </button>
        <button type="button"
                className="wb-button mp-btn"
                data-test-id="media-upload-copy"
                disabled={busy}
                onClick={onCopy}>
          Upload as copy
        </button>
      </div>
    </div>
  );
}

export function UploadDropzone({ dragging, onDragOver, onDragLeave, onDrop, onChoose }: {
  readonly dragging: boolean;
  readonly onDragOver: (event: DragEvent<HTMLDivElement>) => void;
  readonly onDragLeave: () => void;
  readonly onDrop: (event: DragEvent<HTMLDivElement>) => void;
  readonly onChoose: () => void;
}): ReactElement {
  return (
    <div className="wb-media-dropzone"
         data-test-id="media-dropzone"
         data-dragging={dragging ? 'true' : undefined}
         onDragOver={onDragOver}
         onDragLeave={onDragLeave}
         onDrop={onDrop}>
      <p className="wb-media-dropzone__title">Drop a file here, paste with Cmd+V / Ctrl+V, or choose from disk</p>
      <p className="wb-card__meta mp-meta">PNG, JPEG, WebP, AVIF, GIF (up to 20 MB) or MP4, WebM (up to 100 MB)</p>
      <button type="button"
              className="wb-button wb-button--main mp-btn mp-btn--primary"
              data-test-id="media-choose-file"
              onClick={onChoose}>
        Choose file
      </button>
    </div>
  );
}

function UploadAiBar({ aiAuto, aiBusy, aiNotice, busy, onAiDescribe, onAiAutoChange }: {
  readonly aiAuto: boolean;
  readonly aiBusy: boolean;
  readonly aiNotice: string;
  readonly busy: boolean;
  readonly onAiDescribe: () => void;
  readonly onAiAutoChange: (enabled: boolean) => void;
}): ReactElement {
  return (
    <div className="wb-media-ai-bar"
         data-test-id="media-ai-bar">
      <button type="button"
              className="wb-button mp-btn"
              data-test-id="media-ai-describe"
              disabled={busy || aiBusy}
              onClick={onAiDescribe}>
        {aiBusy ? 'Describing…' : 'Describe with AI'}
      </button>
      <label className="wb-media__unused">
        <input type="checkbox"
               checked={aiAuto}
               data-test-id="media-ai-auto"
               disabled={busy}
               onChange={(event) => onAiAutoChange(event.target.checked)} />
        Auto-describe on select
      </label>
      {aiNotice && (
        <span className="wb-card__meta mp-meta"
              role="status"
              data-test-id="media-ai-notice">
          {aiNotice}
        </span>
      )}
    </div>
  );
}

function UploadMetadataFields({ title, description, busy, onTitleChange, onDescriptionChange }: {
  readonly title: string;
  readonly description: string;
  readonly busy: boolean;
  readonly onTitleChange: (value: string) => void;
  readonly onDescriptionChange: (value: string) => void;
}): ReactElement {
  return (
    <>
      <label className="wb-media__field">
        Title
        <input className="wb-input mp-input"
               data-test-id="media-upload-title"
               value={title}
               disabled={busy}
               maxLength={200}
               onChange={(event) => onTitleChange(event.target.value)} />
      </label>
      <div className="wb-media__field"
           role="group"
           aria-labelledby="media-upload-desc-label">
        <span id="media-upload-desc-label">Description (alt text)</span>
        <Composer size="roomy"
                  maxLength={2000}
                  rows={2}
                  value={description}
                  disabled={busy}
                  onChange={onDescriptionChange}
                  testId="media-upload-description" />
      </div>
    </>
  );
}

export interface IUploadEditorSectionProps {
  readonly file: File;
  readonly isImage: boolean;
  readonly previewUrl: string | null;
  readonly dims: IMediaFileDimensions | null;
  readonly preset: TCropPresetId;
  readonly cropRect: ICropRect;
  readonly duplicate: IMediaItem | null;
  readonly ignoreDuplicate: boolean;
  readonly busy: boolean;
  readonly aiAvailable: boolean;
  readonly aiAuto: boolean;
  readonly aiBusy: boolean;
  readonly aiNotice: string;
  readonly title: string;
  readonly description: string;
  readonly onUseExisting: (item: IMediaItem) => void;
  readonly onIgnoreDuplicate: () => void;
  readonly onPresetChange: (preset: TCropPresetId, rect: ICropRect) => void;
  readonly onRectChange: (rect: ICropRect) => void;
  readonly onReplaceFile: () => void;
  readonly onAiDescribe: () => void;
  readonly onAiAutoChange: (enabled: boolean) => void;
  readonly onTitleChange: (value: string) => void;
  readonly onDescriptionChange: (value: string) => void;
}

export function UploadEditorSection(props: IUploadEditorSectionProps): ReactElement {
  return (
    <div className="wb-media-upload__editor">
      {props.duplicate && !props.ignoreDuplicate && (
        <DuplicateBanner duplicate={props.duplicate}
                         busy={props.busy}
                         onUseExisting={() => props.onUseExisting(props.duplicate!)}
                         onCopy={props.onIgnoreDuplicate} />
      )}
      {props.isImage && props.previewUrl ? (
        <MediaCropEditor previewUrl={props.previewUrl}
                         dimensions={props.dims}
                         preset={props.preset}
                         rect={props.cropRect}
                         disabled={props.busy}
                         onPresetChange={props.onPresetChange}
                         onRectChange={props.onRectChange} />
      ) : props.previewUrl ? (
        <video className="wb-media__preview wb-media__preview--large"
               src={props.previewUrl}
               controls
               muted
               playsInline />
      ) : null}
      <div className="wb-actions mp-actions">
        <span className="wb-card__meta mp-meta">{props.file.name}</span>
        <button type="button"
                className="wb-button mp-btn"
                disabled={props.busy}
                onClick={props.onReplaceFile}>
          Replace file
        </button>
      </div>
      {props.aiAvailable && props.isImage && (
        <UploadAiBar aiAuto={props.aiAuto}
                     aiBusy={props.aiBusy}
                     aiNotice={props.aiNotice}
                     busy={props.busy}
                     onAiDescribe={props.onAiDescribe}
                     onAiAutoChange={props.onAiAutoChange} />
      )}
      <UploadMetadataFields title={props.title}
                            description={props.description}
                            busy={props.busy}
                            onTitleChange={props.onTitleChange}
                            onDescriptionChange={props.onDescriptionChange} />
    </div>
  );
}
