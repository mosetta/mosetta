/**
 * @doc ReactHooks
 *
 * Portable React hooks and browser-safe state primitives (`@mosetta/app-kit/react`):
 * `useActionMutation`, `useRevisionSync` (HTTP 409/412 conflict handling, `traceId` extraction,
 * and optional cache tag invalidation), `useCursorList`, SSR-safe `createLocalStore<T>` and
 * `useLocalStore`, `useClipboardCopy`, `useHotkeys`, and `useDebouncedValue`.
 */

export { extractActionError, extractTraceId, isConflictError } from './react/actionError';
export type { IActionCacheInvalidator, IActionMutationError } from './react/actionError';
export { useActionMutation } from './react/useActionMutation';
export type {
  IActionMutationResult,
  IActionMutationState,
  IUseActionMutationOptions,
  TActionMutationStatus,
} from './react/useActionMutation';
export { useRevisionSync } from './react/useRevisionSync';
export type { IRevisionSyncState, IUseRevisionSyncOptions } from './react/useRevisionSync';
export { useCursorList } from './react/useCursorList';
export type {
  ICursorListQuery,
  ICursorListState,
  ICursorPage,
  IUseCursorListOptions,
} from './react/useCursorList';
export { createLocalStore, useLocalStore } from './react/localStore';
export type {
  IKeyValueStorage,
  ILocalStore,
  ILocalStoreOptions,
  IStorageEventLike,
  IStorageEventTarget,
} from './react/localStore';
export { useClipboardCopy } from './react/useClipboardCopy';
export type { IClipboardApi, IClipboardCopyState, IUseClipboardCopyOptions } from './react/useClipboardCopy';
export { matchesHotkeyCombo, parseHotkeyCombo, useHotkeys } from './react/useHotkeys';
export type { IHotkeyBinding, IParsedHotkeyCombo, IUseHotkeysOptions } from './react/useHotkeys';
export { useDebouncedValue } from './react/useDebouncedValue';
