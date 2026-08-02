import { createContext, useContext } from 'react';
import { IWithChildren } from '../commonModels';

// Node settings. NO merging with defaults here:
// defaultSettings() is an EDITOR-side seed copied into node.settings at insertion; what the tree
// carries is complete by contract. Absent settings (a node never touched by the editor) read as {}.
const SettingsContext = createContext<Record<string, unknown>>({});

export function ProvideSettings({
  settings,
  children,
}: IWithChildren & { settings?: Record<string, unknown> }) {
  return (
    <SettingsContext.Provider value={settings ?? {}}
                              children={children}/>
  );
}

export function useSettings<TSettings>(): TSettings {
  return useContext(SettingsContext) as TSettings;
}
