// Public Author SDK surface for `@mosetta/react` (UI tile components, hooks, and navigation).
// - Editor facet APIs live in `@mosetta/react/editor` (for `*.editor.tsx` files).
// - Server-action hooks live in `@mosetta/react/server-action`.
// - Browser boot/mount helpers live in `@mosetta/react/start`.
// - Renderer, runtime, and workbench host seams live in `@mosetta/react/internal`.

export {
  defineComponentSide,
  defineFallbackSide,
  defineRootComponentSide,
} from './utils/definers';
export type {
  IComponentSide,
  IFallbackSide,
} from './utils/definers';
export type { IRefAdapter, IRefContext, IRefOrigin } from '@mosetta/runtime/client';
export { useDi, useDiOptional } from './hooks/di';
export {
  useChildren,
  useComponent,
  useError,
  useNode,
  useNodeOptional,
  useSettings,
} from './hooks/NodeContext';
export type { IChildrenSlot } from './hooks/NodeContext';
export { useRoute, useRouteParam } from './hooks/useRoute';
export { PALETTE_PREVIEW, useIsPreviewMode, usePreviewType } from './hooks/usePreviewType';
export type { TPreviewType } from './hooks/usePreviewType';
export { useMediaSource } from './hooks/useMediaUpload';
export { useAddToHead } from './hooks/useAddToHead';
export { useHttpResponse } from './hooks/useHttpResponse';
export type { IHttpResponseControl, TRedirectStatus } from './hooks/useHttpResponse';
export { useShippedSettings } from './hooks/useShippedSettings';
export { useStyler } from './hooks/useStyler';
export type { IStyler } from './hooks/useStyler';
export { useTheme } from './hooks/useTheme';
export type { IThemeOption, IThemeState } from './hooks/useTheme';
export {
  useHref,
  useHrefBuilder,
  useIsCurrent,
  useLanguages,
} from './hooks/useHref';
export type { IHrefOptions } from './hooks/useHref';
export { Link } from './components/Link';
export type { ILinkProps } from './components/Link';
export { ExtensionSlot, useExtensionContext } from './components/ExtensionSlot';
export type { IExtensionSlotProps } from './components/ExtensionSlot';
