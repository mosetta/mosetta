import { useCallback, useSyncExternalStore } from 'react';
import { useDi } from '@distrojs/react/di';
import { HOST_CONTRACTS_TOKEN } from '@distrojs/runtime/client';

// The `.editor.tsx` facet contract: the HOST owns the draft of the edited node's settings, the
// facet form reads it and mutates through `update(patch)` (shallow merge). Save and validation
// stay host-side — a facet never talks to the content API itself.
//
// The draft crosses the boundary as DATA, under a string name in the host's contracts
// (IMountOptions.host → HOST_CONTRACTS_TOKEN), because a host and the facet it hosts need not be
// written in the same framework. It used to be a react context, which quietly made every settings
// form react-only — the form was rendered BY the editor's own react, and nothing else could be.
// What follows is this binding's reader over that data; another binding writes its own.
export const SETTINGS_DRAFT_CONTRACT = 'settingsDraft';

/** the draft as the HOST provides it: a store, in the shape everything else in this codebase uses */
export interface ISettingsDraftContract<TSettings = Record<string, unknown>> {
  snapshot(): TSettings;
  subscribe(listener: () => void): () => void;
  update(patch: Partial<TSettings>): void;
}

/** the draft as a FORM consumes it — unchanged, so no facet had to be touched */
export interface ISettingsDraft<TSettings = Record<string, unknown>> {
  readonly draft: TSettings;
  update(patch: Partial<TSettings>): void;
}

export function useSettingsDraft<TSettings>(): ISettingsDraft<TSettings> {
  const contracts = useDi(HOST_CONTRACTS_TOKEN);
  const contract = contracts?.[SETTINGS_DRAFT_CONTRACT] as ISettingsDraftContract<TSettings> | undefined;
  if (!contract) {
    throw new Error(`useSettingsDraft: the host provided no "${SETTINGS_DRAFT_CONTRACT}" (an editor facet is mounted BY a host, which hands it the draft)`);
  }
  const snapshot = useCallback(() => contract.snapshot(), [contract]);
  const draft = useSyncExternalStore(contract.subscribe, snapshot, snapshot);
  return { draft, update: contract.update };
}
