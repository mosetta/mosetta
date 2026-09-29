// The workbench's uploader: a File from a settings form → the host signs an upload for exactly
// that file (MEDIA_UPLOAD_PATH: the store's key stays with the host) → the browser PUTs the file
// straight to the store → the file's public URL. Registered ONCE in the workbench container under
// MEDIA_UPLOAD_TOKEN; a hosted form (an Image or a Video block's facet) finds it through the
// parent chain. A video of a hundred megabytes never passes through a server action.
import { DiContainer } from '@distrojs/di';
import { MEDIA_UPLOAD_TOKEN } from '@distrojs/react';
import { MEDIA_UPLOAD_PATH, mediaIssue } from '@distrojs/content/media';

interface ISignedUpload {
  readonly upload?: { readonly method: string; readonly url: string; readonly headers: Readonly<Record<string, string>> };
  readonly url?: string;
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

export function ensureMediaUpload(di: DiContainer): void {
  if (typeof window === 'undefined' || di.hasByToken(MEDIA_UPLOAD_TOKEN)) return;
  di.registerValueOfToken(MEDIA_UPLOAD_TOKEN, {
    async upload(file: File, onProgress?: (fraction: number) => void): Promise<string> {
      const issue = mediaIssue(file.type, file.size);
      if (issue) throw new Error(issue);
      const res = await fetch(MEDIA_UPLOAD_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: file.name, type: file.type, size: file.size }),
      });
      const body = (await res.json().catch(() => null)) as ISignedUpload | null;
      if (!res.ok || !body?.upload || !body.url) throw new Error(refusal(res.status, body));
      await put(body.upload, file, onProgress);
      return body.url;
    },
  });
}
