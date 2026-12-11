// @mosetta/react — the whole react binding in ONE entry. The former /context, /hooks, /tree
// and /di subpaths were one organism pretending to be four: everything depends on the same two
// context instances, a version mismatch kills all of them at once, and every application uses
// them together. One entry → ONE dependency artifact → the singleton discipline holds by
// construction. The subpaths that remain (`/start`, `/ssr`, `/server-action`) stay out for
// closure reasons — react-dom and the action client must not ride into every block — and they
// link THIS artifact externally.
export * from './errors';
export {
  defineComponentSide,
  defineEditorSide,
  defineFallbackSide,
  defineRootComponentSide,
} from './utils/definers';
export type {
  IBlockVariant,
  IComponentSide,
  IEditorSide,
  IFallbackSide,
  IMountHandle,
  IMountOptions,
  IPreviewTree,
  IRootComponentProps,
  IRootComponentSide,
  IWithComponent,
  TPreviewSpec,
} from './utils/definers';
/** @internal Used by first-party editor/workbench tiles only. */
export { markInternalTile } from './utils/definers';
export type { IRefAdapter, IRefContext, IRefOrigin } from '@mosetta/runtime/client';
export { ProvideDi, ProvideDiScope, useDi, useDiOptional, useDiScope } from './hooks/di';
/** @internal */
export { useDiContainerOptional } from './hooks/di';
/** @internal */
export { ProvidedContext } from './utils/ProvidedContext';
export {
  DEFAULT_SLOT,
  useChildren,
  useChildEntries,
  useComponent,
  useError,
  useNode,
  useNodeOptional,
  useRawSettings,
  useSettings,
} from './hooks/NodeContext';
export type { IChildEntry, IChildrenSlot, INodePointer, INodeState, IProvidedChild, IWithError } from './hooks/NodeContext';
/** @internal */
export { ProvideNode, nodeStatesOf } from './hooks/NodeContext';
/** @internal */
export { parseReference, tileScopeClass } from './utils/tileReference';
export { SlotMarker } from './utils/previewSlots';
export type { ISlotDeclaration } from './utils/previewSlots';
/** @internal */
export { DEFAULT_MARKER_HEIGHT, previewSlots, SLOT_ATTRIBUTE, slotKey } from './utils/previewSlots';
export * from './hooks/clientState';
export * from './hooks/usePage';
export * from './hooks/useRoute';
export * from './hooks/usePreviewType';
export { useSettingsDraft } from './hooks/useSettingsDraft';
export type {
  IFieldBinding,
  IPageMetaShape,
  IPageMetaWordsShape,
  IScopeEntry,
  ISettingsDraft,
  ISettingsDraftContract,
} from './hooks/useSettingsDraft';
/** @internal */
export { SETTINGS_DRAFT_TOKEN } from './hooks/useSettingsDraft';
export {
  BlockInspector,
  PageInspector,
  useEditorEndpoint,
  useEditorPlacement,
  useEditorSubject,
  useEditorSubjectId,
  useEditorView,
  useProjectConfig,
  useProviderScope,
  useSettingsBinding,
  useThemeVariables,
} from './hooks/useEditorContracts';
export type {
  IEditorEndpoint,
  IEditorViewsContract,
  IProjectConfigContract,
  IProviderScope,
  ISettingsBinding,
  IThemeVariablesContract,
  TEditorPlacement,
  TInspectorTab,
} from './hooks/useEditorContracts';
/** @internal */
export {
  EDITOR_PROJECT_CONFIG_TOKEN,
  EDITOR_THEME_VARIABLES_TOKEN,
  EDITOR_VIEWS_TOKEN,
  INSPECTOR_TAB_ATTRIBUTE,
} from './hooks/useEditorContracts';
export { useMediaSource, useMediaUpload } from './hooks/useMediaUpload';
export type { IMediaUpload } from './hooks/useMediaUpload';
/** @internal */
export { MEDIA_UPLOAD_TOKEN } from './hooks/useMediaUpload';
export * from './hooks/useTile';
export * from './hooks/useAddToHead';
export * from './hooks/useShippedSettings';
export * from './hooks/useStyler';
export * from './hooks/useTheme';
export * from './hooks/useHref';
export * from './hooks/useRouter';
export { useResolvedSettings } from './hooks/useResolvedSettings';
export * from './hooks/useLocalStorageKey';
export * from './hooks/useTelemetry';
export { BlueprintNodeRenderer } from './components/BlueprintNodeRenderer';
/** @internal */
export { BlueprintRoot, NODE_ID_ATTRIBUTE, NODE_REF_ATTRIBUTE } from './components/BlueprintNodeRenderer';
/** @internal */
export { DefaultRootComponent } from './components/DefaultRootComponent';
export { Link } from './components/Link';
export type { ILinkProps } from './components/Link';
