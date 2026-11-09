/**
 * @doc useMediaUpload
 *
 * For a settings form (the editor side) that offers "upload a picture": the host's uploader, when
 * the host has one — `upload(file, onProgress)` stores the file and answers its public URL. Null
 * where the form is shown by a host without one; the form then shows the URL field alone.
 */

import { SingleDiToken } from '@mosetta/di';
import { PARENT_DI_TOKEN } from '@mosetta/runtime/client';
import { useDi } from './di';

// A settings form may offer "upload a picture" or "upload a video" — but only when the HOST offers
// a way to store one. The workbench registers an uploader under this token in its own container;
// a form reads it through the parent chain (like the settings draft). No host, no uploader → the
// form shows the URL field alone. The contract is a function: a File in (with the progress of a
// long upload reported as it goes), its public URL out.
export interface IMediaUpload {
  upload(file: File, onProgress?: (fraction: number) => void): Promise<string>;
}

export const MEDIA_UPLOAD_TOKEN = new SingleDiToken<IMediaUpload>('MEDIA_UPLOAD_TOKEN');

/** the host's uploader, or null when the form is shown by a host that has none */
export function useMediaUpload(): IMediaUpload | null {
  const parent = useDi(PARENT_DI_TOKEN);
  return parent?.hasByToken(MEDIA_UPLOAD_TOKEN) ? parent.getByToken(MEDIA_UPLOAD_TOKEN) : null;
}
