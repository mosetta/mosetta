import { ContextType, createContext, useContext, useEffect, useRef } from 'react';
import { IWithChildren } from '../commonModels';

import { getIsClient } from '@distrojs/runtime/client';

const clientContext = createContext<{
  isClient: boolean,
  isFirstRender: () => boolean,
}>(undefined!);

export function ProvideClient({ children }: IWithChildren) {
  const renderCount = useRef(0);
  const context = useRef<ContextType<typeof clientContext>>({
    isClient: getIsClient(),
    isFirstRender: () => renderCount.current === 0,
  });

  useEffect(() => {
    renderCount.current++;
  }, []);

  return (
    <clientContext.Provider value={context.current}>
      {children}
    </clientContext.Provider>
  );
}

export function useIsClient() {
  return useContext(clientContext).isClient;
}

export function useIsFirstRender() {
  return useContext(clientContext).isFirstRender;
}
