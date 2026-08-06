// @distrojs/react/tree — the render layer: the recursive tree renderer plus the context
// providers (re-exported from the state-singleton ./context entry).
export { ModuleTreeRoot, ModuleTreeNodeRenderer, NODE_ID_ATTRIBUTE, moduleScopeClass } from './ModuleTreeNodeRenderer';
export { DefaultRootComponent } from './DefaultRootComponent';
export { DefaultPreviewComponent } from './DefaultPreviewComponent';
export { ComponentErrorHandler } from './ComponentErrorHandler';
export {
  previewSlots,
  slotKey,
  SLOT_ATTRIBUTE,
  ProvideChildren,
  ProvideClient,
  ProvideComponent,
  ProvideError,
  ProvidePreview,
  ProvideSettings,
  ProvideSettingsDraft,
  ServerRenderScope,
} from '@distrojs/react/context';
export type { IProvidedChild, IWithError, ISlotDeclaration } from '@distrojs/react/context';
