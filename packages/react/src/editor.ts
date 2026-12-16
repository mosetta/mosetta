/**
 * @doc Editor facet Author SDK (`@mosetta/react/editor`)
 *
 * The dedicated subpath for `*.editor.tsx` tile facets: `defineEditorSide`, `<BlockInspector>`,
 * `<PageInspector>`, settings draft/binding hooks (`useSettingsDraft`, `useSettingsBinding`,
 * `useRawSettings`), editor placement/subject/view hooks (`useEditorPlacement`, `useEditorSubject`,
 * `useEditorSubjectId`, `useEditorEndpoint`, `useEditorView`, `useProviderScope`), and workbench
 * media/theme/config helpers (`useMediaUpload`, `useThemeVariables`, `useProjectConfig`).
 *
 * Import `@mosetta/react/editor` strictly in `*.editor.tsx` facets; `mosetta build` rejects it in
 * `*.component.*` and `*.server.*` facets of user palettes to keep production bundles lean.
 */

export { defineEditorSide } from './utils/definers';
export type {
  IBlockVariant,
  IEditorSide,
  IPreviewSizeDimensions,
  IPreviewTree,
  TPreviewSize,
  TPreviewSizePreset,
  TPreviewSpec,
} from './utils/definers';
export { useRawSettings } from './hooks/NodeContext';
export { useSettingsDraft } from './hooks/useSettingsDraft';
export type { ISettingsDraft } from './hooks/useSettingsDraft';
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
  IProviderScope,
  ISettingsBinding,
  TEditorPlacement,
  TInspectorTab,
} from './hooks/useEditorContracts';
export { useMediaUpload } from './hooks/useMediaUpload';
export type { IMediaUpload } from './hooks/useMediaUpload';
