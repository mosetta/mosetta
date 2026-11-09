/**
 * @doc useIsPreviewMode
 *
 * Whether the block renders inside the editor — on the canvas, or as a specimen in the block
 * picker — rather than on a page a visitor sees. `useIsPreviewMode()` answers yes or no;
 * `usePreviewType()` says which kind (`FULL_APP_PREVIEW` — the whole page on the canvas,
 * `PALETTE_PREVIEW` — a lone specimen), null on a live page. A preview is the real component in
 * an arranged environment: branch on it only to substitute data a live backend would supply, to
 * show an author a hint where a visitor sees nothing, or to keep a block from navigating or
 * starting something of its own inside the canvas.
 */

// Previewness is a CONTAINER fact, not a react context: PREVIEW_TYPE_TOKEN is computed once per
// application in createAppContainer — from the typed mount option (IMountOptions.preview — the
// palette's bubble mounts a specimen) or from the realm mark the preview shell writes before
// bootstrap (the canvas iframe). These are this binding's readers over it.
//
// `useIsPreviewMode()` answers "should I behave like a preview". A branch on it is a move of
// necessity — substituting DATA a live backend would supply — never the default: a preview is
// the REAL component in an arranged environment (IEditorSide.previewServices), because the
// same mechanism will carry the storybook.
//
// `usePreviewType()` answers "what KIND" — for the rare module whose duty depends on the realm
// itself: the preview bridge WORKS inside a full-app preview and is only a description card in
// a palette specimen.
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { useDi } from './di';
import { PREVIEW_TYPE_TOKEN } from '@mosetta/runtime/client';
import type { TPreviewType } from '@mosetta/runtime/client';

export { FULL_APP_PREVIEW, PALETTE_PREVIEW } from '@mosetta/runtime/client';
export type { IMountPreview, TPreviewType } from '@mosetta/runtime/client';

export function usePreviewType(): TPreviewType | null {
  // through the container token, not useDi(PREVIEW_TYPE_TOKEN): a container assembled by hand
  // (a harness, a custom root) carries no registration, and that means "live", not a crash
  const di = useDi(DI_CONTAINER_TOKEN);
  return di.hasByToken(PREVIEW_TYPE_TOKEN) ? di.getByToken(PREVIEW_TYPE_TOKEN) : null;
}

export function useIsPreviewMode(): boolean {
  return usePreviewType() !== null;
}
