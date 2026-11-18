// The workbench's uploader: a File from a settings form → the host signs an upload for exactly
// that file (MEDIA_UPLOAD_PATH: the store's key stays with the host) → the browser PUTs the file
// to private staging → Root saves verified bytes → a stable private reference. Registered ONCE in the workbench container under
// MEDIA_UPLOAD_TOKEN; a hosted form (an Image or a Video block's facet) finds it through the
// parent chain. A video of a hundred megabytes never passes through a server action.
import { mediaDigest } from '@mosetta/content/mediaDigest';
import { SCOPE_PARAM } from '../workbench/workbenchAddress';
import { DiContainer } from '@mosetta/di';
import { MEDIA_UPLOAD_TOKEN } from '@mosetta/react';
import { MEDIA_COMPLETE_PATH, MEDIA_PUBLISH_PATH, parseMediaReference, mediaIssue } from '@mosetta/content/media';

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

/** the PUT itself: XHR, not fetch — a large video needs its progress shown */
function put(signed: NonNullable<ISignedUpload['upload']>, file: File, onProgress?: (fraction: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(signed.method, signed.url);
    for (const [name, value] of Object.entries(signed.headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress?.(e.loaded / e.total);
    };
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`The store refused the file (${xhr.status})`)));
    xhr.onerror = () => reject(new Error('The upload was interrupted — check the connection and try again'));
    xhr.send(file);
  });
}

/** Call before mounting forms, after the host has declared its media endpoint. */
export function ensureMediaUpload(di: DiContainer, path: string | null): void {
  if (!path || typeof window === 'undefined' || di.hasByToken(MEDIA_UPLOAD_TOKEN)) return;
  const previews = new Map<string, string>();
  const clear = () => {
    for (const url of previews.values()) URL.revokeObjectURL(url); previews.clear();
  };
  window.addEventListener('pagehide', clear, { once: true });
  di.registerValueOfToken(MEDIA_UPLOAD_TOKEN, {
    preview(reference: string) {
      return previews.get(reference) ?? null;
    },
    async publish(reference: string) {
      const target = parseMediaReference(reference); if (!target) throw new Error('Select a saved project media reference');
      const response = await fetch(MEDIA_PUBLISH_PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(target) });
      const body = await response.json().catch(() => null) as { url?: string; error?: { message?: string } } | null;
      if (!response.ok || !body?.url) throw new Error(body?.error?.message ?? 'You may not publish this file');
      return body.url;
    },
    async upload(file: File, onProgress?: (fraction: number) => void): Promise<string> {
      const issue = mediaIssue(file.type, file.size);
      if (issue) throw new Error(issue);
      const sha256 = await mediaDigest(file.stream(), file.size);
      const scopeId = new URLSearchParams(window.location.search).get(SCOPE_PARAM) ?? 'common';
      const res = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scopeId, name: file.name, type: file.type, size: file.size, sha256 }),
      });
      const body = (await res.json().catch(() => null)) as ISignedUpload | null;
      if (!res.ok || !body?.upload || !body.ticket) throw new Error(refusal(res.status, body));
      await put(body.upload, file, onProgress);
      const finalized = await fetch(MEDIA_COMPLETE_PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket: body.ticket }) });
      const result = await finalized.json().catch(() => null) as ISignedUpload | null;
      if (!finalized.ok || !result?.reference) throw new Error(refusal(finalized.status, result));
      if (typeof URL.createObjectURL === 'function') {
        if (previews.size >= 8) {
          const first = previews.keys().next().value!; URL.revokeObjectURL(previews.get(first)!); previews.delete(first);
        }
        previews.set(result.reference, URL.createObjectURL(file));
      }
      return result.reference;
    },
  });
}
