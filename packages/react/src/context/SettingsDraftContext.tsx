import { createContext, useContext } from 'react';
import { IWithChildren } from '../commonModels';

// The `.editor.tsx` facet contract:
// the inspector HOST owns the draft of the edited node's settings and provides it here; the facet
// form reads `draft` and mutates via `update(patch)` (shallow merge, host re-renders with the new
// draft). Save/validation stay host-side — the facet never talks to the content API itself.
export interface ISettingsDraft<TSettings = Record<string, unknown>> {
  readonly draft: TSettings;
  update(patch: Partial<TSettings>): void;
}

const SettingsDraftContext = createContext<ISettingsDraft>(undefined!);

export function ProvideSettingsDraft({
  value,
  children,
}: IWithChildren & { value: ISettingsDraft }) {
  return (
    <SettingsDraftContext.Provider value={value}
                                   children={children}/>
  );
}

export function useSettingsDraft<TSettings>(): ISettingsDraft<TSettings> {
  const ctx = useContext(SettingsDraftContext);
  if (!ctx) throw new Error('useSettingsDraft: no ProvideSettingsDraft above (editor facets render inside the inspector host)');
  return ctx as ISettingsDraft<TSettings>;
}
