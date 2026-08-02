import { createContext, useContext } from 'react';
import { IWithChildren } from '../commonModels';

// Preview mode: the editor's canvas renders content trees inside the SAME document as
// the workbench. Modules that must not fully self-instantiate under preview (the dock would
// recurse forever when the workbench page edits ITSELF; buttons should not navigate; heavy
// side-effects should stay off) branch on useIsPreviewMode(). Default is false — prod pages
// never see the flag.
const PreviewContext = createContext<boolean>(false);

export function ProvidePreview({ children }: IWithChildren) {
  return <PreviewContext.Provider value={true}
                                  children={children} />;
}

export function useIsPreviewMode(): boolean {
  return useContext(PreviewContext);
}
