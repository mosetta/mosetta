// Internal host, renderer, runtime, and editor-workbench seams for `@mosetta/react`.
// Not part of the public Author SDK — no semver stability guarantee for external tiles.

export { ReactBindingError, ServerActionCallError } from './errors';
export type { IReactBindingErrorOptions, TReactBindingErrorType } from './errors';

export { markInternalTile } from './utils/definers';
export type {
  IMountHandle,
  IMountOptions,
  IRootComponentProps,
  IRootComponentSide,
  IWithComponent,
} from './utils/definers';

export { ProvideDi, ProvideDiScope, useDiContainerOptional, useDiScope } from './hooks/di';
export { ProvidedContext } from './utils/ProvidedContext';
export type { IProvidedContextOptions } from './utils/ProvidedContext';

export {
  DEFAULT_SLOT,
  nodeStatesOf,
  ProvideNode,
  useChildEntries,
} from './hooks/NodeContext';
export type {
  IChildEntry,
  INodePointer,
  INodeState,
  IProvidedChild,
  IWithError,
} from './hooks/NodeContext';

export { parseReference, tileScopeClass } from './utils/tileReference';
export {
  DEFAULT_MARKER_HEIGHT,
  previewSlots,
  SLOT_ATTRIBUTE,
  slotKey,
  SlotMarker,
} from './utils/previewSlots';
export type { ISlotDeclaration } from './utils/previewSlots';

export { useHydrated, useIsClient, useIsFirstRender } from './hooks/clientState';
export { usePage, usePageOf, usePageValue } from './hooks/usePage';
export { FULL_APP_PREVIEW } from './hooks/usePreviewType';
export type { IMountPreview } from './hooks/usePreviewType';

export { SETTINGS_DRAFT_TOKEN } from './hooks/useSettingsDraft';
export type {
  IFieldBinding,
  IPageMetaShape,
  IPageMetaWordsShape,
  IScopeEntry,
  ISettingsDraftContract,
} from './hooks/useSettingsDraft';

export {
  EDITOR_PROJECT_CONFIG_TOKEN,
  EDITOR_THEME_VARIABLES_TOKEN,
  EDITOR_VIEWS_TOKEN,
  INSPECTOR_TAB_ATTRIBUTE,
} from './hooks/useEditorContracts';
export type {
  IEditorViewsContract,
  IProjectConfigContract,
  IThemeVariablesContract,
} from './hooks/useEditorContracts';

export { MEDIA_UPLOAD_TOKEN } from './hooks/useMediaUpload';
export { useTile } from './hooks/useTile';
export { THEME_TOKEN, ThemeControl } from './hooks/useTheme';
export type { IThemeControl } from './hooks/useTheme';
export { useRouter } from './hooks/useRouter';
export type { IRouterHandle } from './hooks/useRouter';
export { useNavigate } from './hooks/useHref';
export { RefValueReader, useResolvedSettings } from './hooks/useResolvedSettings';
export type { IReadRefOptions } from './hooks/useResolvedSettings';
export { useLocalStorageKey } from './hooks/useLocalStorageKey';
export type { ILocalStorageState } from './hooks/useLocalStorageKey';
export { useTelemetry } from './hooks/useTelemetry';

export {
  BlueprintNodeRenderer,
  BlueprintRoot,
  NODE_ID_ATTRIBUTE,
  NODE_REF_ATTRIBUTE,
} from './components/BlueprintNodeRenderer';
export { ComponentErrorHandler } from './components/ComponentErrorHandler';
export { DefaultRootComponent } from './components/DefaultRootComponent';
