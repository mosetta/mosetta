import { useId, useState } from 'react';
import type { ReactElement } from 'react';
import { acceptedTypes } from '@mosetta/content/media';
import { Errors } from '@mosetta/core';
import type { IMediaUpload } from '@mosetta/react/editor';
import { MediaCatalog } from './mediaModel';
import type { IMediaPickedMeta } from './mediaModel';
import {
  PickerActionBar,
  PickerModals,
  SelectedPreview,
  resolveKind,
  resolvePreviewSrc,
  useMediaEnvironment,
} from './mediaPickerParts';
import type { TMediaPickerKind, TMediaPickerMode } from './mediaPickerParts';

export type { TMediaPickerKind, TMediaPickerMode };

export interface IMediaPickerProps {
  readonly value: string;
  readonly onChange: (reference: string, meta?: IMediaPickedMeta) => void;
  readonly kind?: TMediaPickerKind;
  readonly label?: string;
  readonly allowPublish?: boolean;
  readonly allowUrlInput?: boolean;
  readonly onUpload?: (file: File, onProgress?: (fraction: number) => void) => Promise<string>;
  readonly disabled?: boolean;
  readonly field?: string;
  readonly placeholder?: string;
  readonly scopeClassName?: string;
  /** Optional host capability detector override (defaults to cached `/__mosetta__/project` probe). */
  readonly detectHost?: () => Promise<string | null>;
}

function resolveAccept(mediaKind: 'image' | 'video' | undefined): string {
  return mediaKind ? acceptedTypes(mediaKind) : [acceptedTypes('image'), acceptedTypes('video')].join(',');
}

function resolveNoun(field: string, mediaKind: 'image' | 'video' | undefined): string {
  return field === 'poster' ? 'poster' : (mediaKind ?? 'file');
}

function usePickerActions(params: {
  readonly value: string;
  readonly disabled: boolean;
  readonly uploader: IMediaUpload | null;
  readonly onUpload?: IMediaPickerProps['onUpload'];
  readonly onChange: IMediaPickerProps['onChange'];
}) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  async function run(task: () => Promise<void>): Promise<void> {
    setBusy(true);
    try {
      await task();
    } catch (error) {
      setStatus(Errors.toError(error).message);
    } finally {
      setBusy(false);
    }
  }

  function handleStandaloneFile(picked: File | undefined): void {
    if (!picked || !params.onUpload || params.disabled) return;
    setStatus('Uploading…');
    void run(async () => {
      const reference = await params.onUpload!(picked, (f) => setStatus(`Uploading… ${Math.round(f * 100)}%`));
      params.onChange(reference, { alt: MediaCatalog.titleFromFilename(picked.name), mimeType: picked.type });
      setStatus(null);
    });
  }

  function handlePublish(): void {
    if (!params.uploader?.publish || !params.value || busy || params.disabled) return;
    setStatus('Publishing…');
    void run(async () => {
      await params.uploader!.publish!(params.value);
      setStatus('File published');
    });
  }

  return { busy, setBusy, status, handleStandaloneFile, handlePublish };
}

function derivePickerConfig(props: IMediaPickerProps, mode: TMediaPickerMode, uploader: IMediaUpload | null) {
  const field = props.field ?? 'src';
  const disabled = props.disabled ?? false;
  const mediaKind = resolveKind(props.kind);
  const hasHostMedia = mode === 'di' || mode === 'host';
  const noun = resolveNoun(field, mediaKind);
  const canPublish = Boolean(
    props.allowPublish && hasHostMedia && uploader?.publish && props.value.startsWith('/__mosetta__/media/resource/'),
  );
  return {
    field,
    disabled,
    mediaKind,
    hasHostMedia,
    noun,
    canPublish,
    allowUrlInput: props.allowUrlInput ?? true,
    previewSrc: mode === 'preview' ? '' : resolvePreviewSrc(props.value, uploader),
    placeholder: props.placeholder ?? `Enter ${noun} URL or media reference`,
  };
}

/**
 * Reusable MediaPicker for any Mosetta `.editor.tsx` form or standalone React UI.
 * Auto-detects SSR/preview, DI `MEDIA_UPLOAD_TOKEN`, live `/__mosetta__/media/*` host doors,
 * and standalone fallback without author configuration.
 */
export function MediaPicker(props: IMediaPickerProps): ReactElement {
  const inputId = useId();
  const { mode, uploader } = useMediaEnvironment(props.detectHost);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const cfg = derivePickerConfig(props, mode, uploader);
  const actions = usePickerActions({
    value: props.value,
    disabled: cfg.disabled,
    uploader,
    onUpload: props.onUpload,
    onChange: props.onChange,
  });

  return (
    <div className="mp-picker"
         data-test-id={`media-picker-${cfg.field}`}
         data-media-mode={mode}>
      {props.label && <label className="mp-picker__label"
                             htmlFor={inputId}>{props.label}</label>}
      <PickerActionBar mode={mode}
                       hasHostMedia={cfg.hasHostMedia}
                       hasUploader={Boolean(uploader)}
                       hasStandaloneUpload={Boolean(props.onUpload)}
                       canPublish={cfg.canPublish}
                       disabled={cfg.disabled}
                       busy={actions.busy}
                       field={cfg.field}
                       mediaKind={cfg.mediaKind}
                       noun={cfg.noun}
                       accept={resolveAccept(cfg.mediaKind)}
                       onPickClick={() => setLibraryOpen(true)}
                       onUploadClick={() => setUploadOpen(true)}
                       onStandaloneFile={actions.handleStandaloneFile}
                       onPublish={actions.handlePublish} />
      <SelectedPreview src={cfg.previewSrc}
                       kind={cfg.mediaKind} />
      {actions.status && <p className="mp-meta"
                            role="status"
                            data-upload-status>{actions.status}</p>}
      {cfg.allowUrlInput && (
        <input id={inputId}
               type="text"
               className="wb-input mp-input"
               data-field={cfg.field}
               data-test-id={`media-url-${cfg.field}`}
               value={props.value}
               disabled={cfg.disabled || mode === 'preview'}
               placeholder={cfg.placeholder}
               onChange={(event) => props.onChange(event.target.value)} />
      )}
      {cfg.hasHostMedia && uploader && (
        <PickerModals uploader={uploader}
                      mediaKind={cfg.mediaKind}
                      scopeClassName={props.scopeClassName}
                      libraryOpen={libraryOpen}
                      uploadOpen={uploadOpen}
                      busy={actions.busy}
                      onBusy={actions.setBusy}
                      onCloseLibrary={() => setLibraryOpen(false)}
                      onCloseUpload={() => setUploadOpen(false)}
                      onSelect={props.onChange} />
      )}
    </div>
  );
}
