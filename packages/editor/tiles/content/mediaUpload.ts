// The workbench's uploader: signs an upload via the host media endpoint, PUTs bytes directly
// with XHR progress reporting, and finalizes/publishes saved media references.
import { MEDIA_COMPLETE_PATH, MEDIA_PUBLISH_PATH, mediaIssue, parseMediaReference } from '@mosetta/content/media';
import { mediaDigest } from '@mosetta/content/mediaDigest';
import { DiContainer } from '@mosetta/di';
import { MEDIA_UPLOAD_TOKEN } from '@mosetta/react/internal';
import { EditorRequestError, EditorValidationError } from '../../src/errors';
import { SCOPE_PARAM } from '../workbench/workbenchAddress';

interface ISignedUpload {
  readonly upload?: { readonly method: string; readonly url: string; readonly headers: Readonly<Record<string, string>> };
  readonly ticket?: string;
  readonly reference?: string;
  readonly error?: { readonly code?: string; readonly message?: string };
}

const refusal = (status: number, body: ISignedUpload | null): string => {
  if (body?.error?.message) return body.error.message;
  if (status === 401) return 'Your editing session has ended — reload the page to sign in again (nothing on the page is lost)';
  if (status === 403) return 'You may not upload to this project';
  return `The upload could not start (${status})`;
};

/** PUTs a file via XHR so large media uploads report progress to the settings form. */
function putWithProgress(signed: NonNullable<ISignedUpload['upload']>, file: File, onProgress?: (fraction: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(signed.method, signed.url);
    for (const [name, value] of Object.entries(signed.headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress?.(e.loaded / e.total);
    };
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300
      ? resolve()
      : reject(new EditorRequestError(`The store refused the file (${xhr.status})`, xhr.status)));
    xhr.onerror = () => reject(new EditorRequestError('The upload was interrupted — check the connection and try again', 0));
    xhr.send(file);
  });
}

/** Handles media staging, progress-tracked upload, finalization, publishing, and local blob previews. */
export class MediaUploadClient {
  private readonly previews = new Map<string, string>();

  constructor(private readonly uploadPath: string) {
    window.addEventListener('pagehide', () => this.clearPreviews(), { once: true });
  }

  private clearPreviews(): void {
    for (const url of this.previews.values()) URL.revokeObjectURL(url);
    this.previews.clear();
  }

  readonly preview = (reference: string): string | null => this.previews.get(reference) ?? null;

  readonly publish = async (reference: string): Promise<string> => {
    const target = parseMediaReference(reference);
    if (!target) throw new EditorValidationError('Select a saved project media reference');
    const response = await fetch(MEDIA_PUBLISH_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(target),
    });
    const body = await response.json().catch(() => null) as { url?: string; error?: { message?: string } } | null;
    if (!response.ok || !body?.url) {
      throw new EditorRequestError(body?.error?.message ?? 'You may not publish this file', response.status);
    }
    return body.url;
  };

  readonly upload = async (file: File, onProgress?: (fraction: number) => void): Promise<string> => {
    const issue = mediaIssue(file.type, file.size);
    if (issue) throw new EditorValidationError(issue);
    const sha256 = await mediaDigest(file.stream(), file.size);
    const scopeId = new URLSearchParams(window.location.search).get(SCOPE_PARAM) ?? 'common';
    const res = await fetch(this.uploadPath, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scopeId, name: file.name, type: file.type, size: file.size, sha256 }),
    });
    const body = (await res.json().catch(() => null)) as ISignedUpload | null;
    if (!res.ok || !body?.upload || !body.ticket) throw new EditorRequestError(refusal(res.status, body), res.status);
    await putWithProgress(body.upload, file, onProgress);
    const finalized = await fetch(MEDIA_COMPLETE_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: body.ticket }),
    });
    const result = await finalized.json().catch(() => null) as ISignedUpload | null;
    if (!finalized.ok || !result?.reference) throw new EditorRequestError(refusal(finalized.status, result), finalized.status);
    this.rememberPreview(result.reference, file);
    return result.reference;
  };

  private rememberPreview(reference: string, file: File): void {
    if (typeof URL.createObjectURL !== 'function') return;
    if (this.previews.size >= 8) {
      const first = this.previews.keys().next().value!;
      URL.revokeObjectURL(this.previews.get(first)!);
      this.previews.delete(first);
    }
    this.previews.set(reference, URL.createObjectURL(file));
  }
}

/** Call before mounting forms, after the host has declared its media endpoint. */
export function ensureMediaUpload(di: DiContainer, path: string | null): void {
  if (!path || typeof window === 'undefined' || di.hasByToken(MEDIA_UPLOAD_TOKEN)) return;
  di.registerValueOfToken(MEDIA_UPLOAD_TOKEN, new MediaUploadClient(path));
}
