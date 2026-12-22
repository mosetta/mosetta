import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import type { TMediaKind } from '@mosetta/content/media';
import { useIsPreviewMode } from '@mosetta/react';
import type { IMediaUpload } from '@mosetta/react/editor';
import { MEDIA_UPLOAD_TOKEN, useDiContainerOptional, useDiScope } from '@mosetta/react/internal';
import { PARENT_DI_TOKEN } from '@mosetta/runtime/client';
import { Modal } from '@mosetta/ui';
import { MediaBrowser } from './mediaBrowser';
import { MediaCatalog, detectHostMediaCapability } from './mediaModel';
import type { IMediaPickedMeta } from './mediaModel';
import { MediaUploadClient } from './mediaUploadClient';
import { MediaUploadModal } from './mediaUploadModal';

export type TMediaPickerKind = TMediaKind | 'any';
export type TMediaPickerMode = 'preview' | 'di' | 'host' | 'standalone';

const hostClients = new Map<string, MediaUploadClient>();

function hostUploaderFor(uploadPath: string): MediaUploadClient {
  let client = hostClients.get(uploadPath);
  if (!client) {
    client = new MediaUploadClient(uploadPath);
    hostClients.set(uploadPath, client);
  }
  return client;
}

export function resolveKind(kind: TMediaPickerKind | undefined): TMediaKind | undefined {
  return kind === 'image' || kind === 'video' ? kind : undefined;
}

export function resolvePreviewSrc(value: string, uploader: IMediaUpload | null): string {
  if (!value) return '';
  const localPreview = uploader?.preview?.(value);
  if (localPreview) return localPreview;
  if (
    value.startsWith('http://')
    || value.startsWith('https://')
    || value.startsWith('data:')
    || value.startsWith('/__mosetta__/media/resource/')
  ) {
    return value;
  }
  return '';
}

export function useMediaEnvironment(detectHost: (() => Promise<string | null>) | undefined): {
  readonly mode: TMediaPickerMode;
  readonly uploader: IMediaUpload | null;
} {
  const isPreview = useIsPreviewMode();
  const isSsr = typeof window === 'undefined';
  const di = useDiContainerOptional();
  const scope = useDiScope();
  const directUploader = di?.tryGetByToken(MEDIA_UPLOAD_TOKEN, scope) ?? null;
  const parentDi = di?.tryGetByToken(PARENT_DI_TOKEN, scope) ?? null;
  const diUploader = directUploader
    ?? (parentDi?.hasByToken(MEDIA_UPLOAD_TOKEN) ? parentDi.getByToken(MEDIA_UPLOAD_TOKEN) : null);

  const [hostPath, setHostPath] = useState<string | null>(null);
  const shouldProbeHost = !isSsr && !isPreview && !diUploader;

  useEffect(() => {
    if (!shouldProbeHost) return undefined;
    let cancelled = false;
    const probe = detectHost ?? detectHostMediaCapability;
    void probe().then((path) => {
      if (!cancelled) setHostPath(path);
    });
    return () => {
      cancelled = true;
    };
  }, [shouldProbeHost, detectHost]);

  if (isSsr || isPreview) return { mode: 'preview', uploader: null };
  if (diUploader) return { mode: 'di', uploader: diUploader };
  if (hostPath) return { mode: 'host', uploader: hostUploaderFor(hostPath) };
  return { mode: 'standalone', uploader: null };
}

export function SelectedPreview({ src, kind }: {
  readonly src: string;
  readonly kind: TMediaKind | undefined;
}): ReactElement | null {
  if (!src) return null;
  if (kind === 'video') {
    return (
      <video className="mp-picker__preview"
             src={src}
             controls
             preload="metadata"
             playsInline />
    );
  }
  return (
    <img className="mp-picker__preview"
         src={src}
         alt="Selected media preview" />
  );
}

export function PickerActionBar({
  mode,
  hasHostMedia,
  hasUploader,
  hasStandaloneUpload,
  canPublish,
  disabled,
  busy,
  field,
  mediaKind,
  noun,
  accept,
  onPickClick,
  onUploadClick,
  onStandaloneFile,
  onPublish,
}: {
  readonly mode: TMediaPickerMode;
  readonly hasHostMedia: boolean;
  readonly hasUploader: boolean;
  readonly hasStandaloneUpload: boolean;
  readonly canPublish: boolean;
  readonly disabled: boolean;
  readonly busy: boolean;
  readonly field: string;
  readonly mediaKind: TMediaKind | undefined;
  readonly noun: string;
  readonly accept: string;
  readonly onPickClick: () => void;
  readonly onUploadClick: () => void;
  readonly onStandaloneFile: (file: File | undefined) => void;
  readonly onPublish: () => void;
}): ReactElement | null {
  const inputRef = useRef<HTMLInputElement>(null);
  if (mode === 'preview') return null;
  const uploadAction = field === 'poster' ? 'upload-poster' : mediaKind ? `upload-${mediaKind}` : 'upload-media';
  return (
    <div className="mp-picker__actions">
      {hasHostMedia && hasUploader && (
        <>
          <button type="button"
                  className="wb-button mp-btn"
                  data-test-id={`media-pick-${field}`}
                  disabled={disabled || busy}
                  onClick={onPickClick}>
            Choose {noun} from media
          </button>
          <button type="button"
                  className="wb-button mp-btn"
                  data-action={uploadAction}
                  data-test-id={`media-upload-${field}`}
                  disabled={disabled || busy}
                  onClick={onUploadClick}>
            Upload {noun}
          </button>
        </>
      )}
      {mode === 'standalone' && hasStandaloneUpload && (
        <>
          <input ref={inputRef}
                 type="file"
                 hidden
                 accept={accept}
                 data-field="upload"
                 onChange={(event) => {
                   const picked = event.target.files?.[0];
                   if (inputRef.current) inputRef.current.value = '';
                   onStandaloneFile(picked);
                 }} />
          <button type="button"
                  className="wb-button mp-btn"
                  data-test-id={`media-upload-${field}`}
                  disabled={disabled || busy}
                  onClick={() => inputRef.current?.click()}>
            Upload {noun}
          </button>
        </>
      )}
      {canPublish && (
        <button type="button"
                className="wb-button mp-btn"
                data-test-id={`media-publish-${field}`}
                disabled={disabled || busy}
                onClick={onPublish}>
          Publish {noun}
        </button>
      )}
    </div>
  );
}

export function PickerModals({
  uploader,
  mediaKind,
  scopeClassName,
  libraryOpen,
  uploadOpen,
  busy,
  onBusy,
  onCloseLibrary,
  onCloseUpload,
  onSelect,
}: {
  readonly uploader: IMediaUpload;
  readonly mediaKind: TMediaKind | undefined;
  readonly scopeClassName?: string;
  readonly libraryOpen: boolean;
  readonly uploadOpen: boolean;
  readonly busy: boolean;
  readonly onBusy: (busy: boolean) => void;
  readonly onCloseLibrary: () => void;
  readonly onCloseUpload: () => void;
  readonly onSelect: (reference: string, meta?: IMediaPickedMeta) => void;
}): ReactElement {
  const searchRef = useRef<HTMLInputElement>(null);
  return (
    <>
      {libraryOpen && (
        <Modal open
               className="wb-media-picker"
               scopeClassName={scopeClassName}
               title="Choose project media"
               testId="media-picker"
               onClose={onCloseLibrary}
               closeDisabled={busy}>
          <MediaBrowser search={searchRef}
                        uploader={uploader}
                        kind={mediaKind}
                        scopeClassName={scopeClassName}
                        onBusy={onBusy}
                        onPick={(reference, meta) => {
                          onSelect(reference, meta);
                          onCloseLibrary();
                        }} />
        </Modal>
      )}
      {uploadOpen && (
        <MediaUploadModal open
                          uploader={uploader}
                          kind={mediaKind}
                          scopeClassName={scopeClassName}
                          onClose={onCloseUpload}
                          onUseExisting={(existing) => {
                            onCloseUpload();
                            onSelect(existing.reference, MediaCatalog.metaOf(existing));
                          }}
                          onUploaded={(reference, item) => {
                            onCloseUpload();
                            onSelect(reference, item ? MediaCatalog.metaOf(item) : undefined);
                          }} />
      )}
    </>
  );
}
