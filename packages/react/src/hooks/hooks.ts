// @distrojs/react/hooks — the data-access surface of module code (data flows through hooks,
// never props). Context-backed hooks re-export from the state-singleton entry (./context).
export {
  DEFAULT_SLOT,
  useChildren,
  useComponent,
  useError,
  useIsClient,
  useIsFirstRender,
  useIsPreviewMode,
  usePage,
  usePreviewType,
  useSettings,
  useSettingsDraft,
  FULL_APP_PREVIEW,
  PALETTE_PREVIEW,
  PREVIEW_CONTRACT,
  SETTINGS_DRAFT_CONTRACT,
} from '@distrojs/react/context';
export type { ISettingsDraft, ISettingsDraftContract, IProvidedChild, IChildrenSlot, IPreviewHostContract, TPreviewType } from '@distrojs/react/context';
export { useModule } from './useModule';
export { useAddToHead } from './useAddToHead';
export { useLocalStorageKey } from './useLocalStorageKey';
