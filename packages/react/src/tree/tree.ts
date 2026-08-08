// @distrojs/react/tree — the render layer: the recursive tree renderer plus the node-pointer
// surface (re-exported from the state-singleton ./context entry).
export { ModuleTreeRoot, ModuleTreeNodeRenderer, NODE_ID_ATTRIBUTE, moduleScopeClass } from './ModuleTreeNodeRenderer';
export { DefaultRootComponent } from './DefaultRootComponent';
export { ComponentErrorHandler } from './ComponentErrorHandler';
export {
  previewSlots,
  slotKey,
  SLOT_ATTRIBUTE,
  ProvideNode,
  useNode,
  nodeStatesOf,
  parseReference,
} from '@distrojs/react/context';
export type { IProvidedChild, IWithError, ISlotDeclaration, INodePointer, INodeState } from '@distrojs/react/context';
