// Client-side editing session, pure immutable tree operations, clipboard/history helpers, and hub.
export { IDLE_EDITING_STATE, EditingStateGuards } from './editingTypes';
export type { IInsertionPoint, ISelectedSlot, IEditingState } from './editingTypes';

export {
  PageTreeOps,
  findNodeDoc,
  pickedForest,
  renumberBlocks,
  updateNodeSettingsInDoc,
  insertChildInDoc,
  setNodeSsrInDoc,
  setNodeAutoBindInDoc,
  removeNodeFromDoc,
  moveNodeInDoc,
  recordAction,
  nextNodeId,
} from './editingTree';
export type { IInsertAt, IMoveNodeOptions } from './editingTree';

export { EditingClipboard, EditingHistory } from './editingClipboard';
export type { IClipboardMutation } from './editingClipboard';

export { EditingSession, EDITING_SESSION_TOKEN } from './editingSession';

export {
  DEFAULT_EDITING_SESSION_KEY,
  EditingSessionHub,
  EDITING_SESSION_HUB_TOKEN,
  ensureEditingSession,
  editingSessionHubOf,
} from './editingHub';
