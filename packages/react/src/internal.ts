// Internal host and editor seams for `@mosetta/react`.
// Not part of the public Author SDK — no semver stability guarantee for external tiles.

export { ComponentErrorHandler } from './components/ComponentErrorHandler';
export { RefValueReader } from './hooks/useResolvedSettings';
export type { IReadRefOptions } from './hooks/useResolvedSettings';

export {
  BlueprintRoot,
  DEFAULT_MARKER_HEIGHT,
  DefaultRootComponent,
  EDITOR_PROJECT_CONFIG_TOKEN,
  EDITOR_THEME_VARIABLES_TOKEN,
  EDITOR_VIEWS_TOKEN,
  INSPECTOR_TAB_ATTRIBUTE,
  markInternalTile,
  MEDIA_UPLOAD_TOKEN,
  NODE_ID_ATTRIBUTE,
  NODE_REF_ATTRIBUTE,
  nodeStatesOf,
  parseReference,
  previewSlots,
  ProvidedContext,
  ProvideNode,
  SETTINGS_DRAFT_TOKEN,
  SLOT_ATTRIBUTE,
  slotKey,
  tileScopeClass,
  useDiContainerOptional,
} from './react';
