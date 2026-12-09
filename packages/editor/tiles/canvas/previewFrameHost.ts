// Optional DI contract allowing an embedded client-only editor host (such as the live landing
// demo) to mount a local preview document directly into the Canvas iframe without hitting a
// server `?previewToken=` endpoint.
import { SingleDiToken } from '@mosetta/di';
import type { IPageDoc } from '@mosetta/content';

export interface IPreviewFrameHost {
  mount(
    iframe: HTMLIFrameElement,
    initialDoc: IPageDoc,
    connect: (port: MessagePort) => void,
  ): () => void;
}

export const PREVIEW_FRAME_HOST_TOKEN = new SingleDiToken<IPreviewFrameHost>('@mosetta/editor/preview-frame-host');
