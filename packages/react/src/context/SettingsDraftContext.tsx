import { useCallback, useSyncExternalStore } from 'react';
import { SingleDiToken } from '@distrojs/di';
import { PARENT_DI_TOKEN } from '@distrojs/runtime/client';
import { useDi } from '@distrojs/react/di';

// The `.editor.tsx` facet contract: the HOST owns the draft of the edited node's settings, the
// facet form reads it and mutates through `update(patch)` (shallow merge). Save and validation
// stay host-side — a facet never talks to the content API itself.
//
// The draft crosses the mount boundary through the PARENT container (IMountOptions.parentDi →
// PARENT_DI_TOKEN): the workbench registers the store under this token in ITS OWN container, and
// the form reads it through the door. Tokens are string-keyed, so a form built against another
// copy of the packages — or another binding entirely — resolves the same name. What follows is
// this binding's reader; another binding writes its own.
export const SETTINGS_DRAFT_TOKEN = new SingleDiToken<ISettingsDraftContract>('SETTINGS_DRAFT_TOKEN');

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
  const parent = useDi(PARENT_DI_TOKEN);
  const contract = parent?.hasByToken(SETTINGS_DRAFT_TOKEN)
    ? (parent.getByToken(SETTINGS_DRAFT_TOKEN) as ISettingsDraftContract<TSettings>)
    : undefined;
  if (!contract) {
    throw new Error('useSettingsDraft: no parent application provides a settings draft (an editor facet is mounted BY a workbench, which registers the draft in its own container)');
  }
  const snapshot = useCallback(() => contract.snapshot(), [contract]);
  const draft = useSyncExternalStore(contract.subscribe, snapshot, snapshot);
  return { draft, update: contract.update };
}
