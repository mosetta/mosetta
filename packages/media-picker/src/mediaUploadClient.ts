import { MEDIA_COMPLETE_PATH, MEDIA_PUBLISH_PATH, MEDIA_UPLOAD_PATH, mediaIssue, parseMediaReference } from '@mosetta/content/media';
import type { DiContainer } from '@mosetta/di';
import { MEDIA_UPLOAD_TOKEN } from '@mosetta/react/internal';
import type { IMediaUpload } from '@mosetta/react/editor';
import { MediaPickerRequestError, MediaPickerValidationError } from './errors';
import { computeFileSha256 } from './mediaImageProcessor';

interface ISignedUpload {
  readonly upload?: { readonly method: string; readonly url: string; readonly headers: Readonly<Record<string, string>> };
  readonly ticket?: string;
  readonly reference?: string;
  readonly error?: { readonly code?: string; readonly message?: string };
}

const DEFAULT_SCOPE_PARAM = 'scope';

const refusal = (status: number, body: ISignedUpload | null): string => {
  if (body?.error?.message) return body.error.message;
  if (status === 401) return 'Your editing session has ended — reload the page to sign in again (nothing on the page is lost)';
  if (status === 403) return 'You may not upload to this project';
  return `The upload could not start (${status})`;
};

function putWithProgress(
  signed: NonNullable<ISignedUpload['upload']>,
  file: File,
  onProgress?: (fraction: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(signed.method, signed.url);
    for (const [name, value] of Object.entries(signed.headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(event.loaded / event.total);
    };
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300
      ? resolve()
      : reject(new MediaPickerRequestError(`The store refused the file (${xhr.status})`, xhr.status)));
    xhr.onerror = () => reject(new MediaPickerRequestError('The upload was interrupted — check the connection and try again', 0));
    xhr.send(file);
  });
}

/** Handles media staging, XHR progress-tracked upload, finalization, publishing, and local blob previews. */
export class MediaUploadClient implements IMediaUpload {
  private readonly previews = new Map<string, string>();

  private readonly scopeParam: string;

  constructor(
    private readonly uploadPath: string = MEDIA_UPLOAD_PATH,
    options?: { readonly scopeParam?: string },
  ) {
    this.scopeParam = options?.scopeParam ?? DEFAULT_SCOPE_PARAM;
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', () => this.clearPreviews(), { once: true });
    }
  }

  private clearPreviews(): void {
    for (const url of this.previews.values()) URL.revokeObjectURL(url);
    this.previews.clear();
  }

  readonly preview = (reference: string): string | null => this.previews.get(reference) ?? null;

  readonly publish = async (reference: string): Promise<string> => {
    const target = parseMediaReference(reference);
    if (!target) throw new MediaPickerValidationError('Select a saved project media reference');
    const response = await fetch(MEDIA_PUBLISH_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(target),
    });
    const body = await response.json().catch(() => null) as { url?: string; error?: { message?: string } } | null;
    if (!response.ok || !body?.url) {
      throw new MediaPickerRequestError(body?.error?.message ?? 'You may not publish this file', response.status);
    }
    return body.url;
  };

  readonly upload = async (file: File, onProgress?: (fraction: number) => void): Promise<string> => {
    const issue = mediaIssue(file.type, file.size);
    if (issue) throw new MediaPickerValidationError(issue);
    const sha256 = await computeFileSha256(file);
    if (!sha256) throw new MediaPickerRequestError('Could not compute media digest.');
    const scopeId = typeof window !== 'undefined'
      ? new URLSearchParams(window.location.search).get(this.scopeParam) ?? 'common'
      : 'common';
    const res = await fetch(this.uploadPath, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scopeId, name: file.name, type: file.type, size: file.size, sha256 }),
    });
    const body = (await res.json().catch(() => null)) as ISignedUpload | null;
    if (!res.ok || !body?.upload || !body.ticket) throw new MediaPickerRequestError(refusal(res.status, body), res.status);
    await putWithProgress(body.upload, file, onProgress);
    const finalized = await fetch(MEDIA_COMPLETE_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: body.ticket }),
    });
    const result = await finalized.json().catch(() => null) as ISignedUpload | null;
    if (!finalized.ok || !result?.reference) throw new MediaPickerRequestError(refusal(finalized.status, result), finalized.status);
    this.rememberPreview(result.reference, file);
    return result.reference;
  };

  private rememberPreview(reference: string, file: File): void {
    if (typeof URL.createObjectURL !== 'function') return;
    if (this.previews.size >= 8) {
      const first = this.previews.keys().next().value;
      if (first !== undefined) {
        const prev = this.previews.get(first);
        if (prev) URL.revokeObjectURL(prev);
        this.previews.delete(first);
      }
    }
    this.previews.set(reference, URL.createObjectURL(file));
  }
}

/** Registers a host `MediaUploadClient` on a DI container if not already present. */
export function ensureMediaUpload(di: DiContainer, path: string | null): void {
  if (!path || typeof window === 'undefined' || di.hasByToken(MEDIA_UPLOAD_TOKEN)) return;
  di.registerValueOfToken(MEDIA_UPLOAD_TOKEN, new MediaUploadClient(path));
}
