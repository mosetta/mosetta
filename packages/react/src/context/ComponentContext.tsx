import { IWithModuleReference } from '@distrojs/core';
import { createContext, useContext } from 'react';
import { IWithChildren } from '../commonModels';

type IComponentContext = IWithModuleReference;

const ComponentContext = createContext<IComponentContext>(undefined!);

export function ProvideComponent({
  reference,
  children,
}: IWithChildren & IComponentContext) {
  return (
    <ComponentContext.Provider value={{ reference }}
                               children={children}/>
  );
}

export function useComponent() {
  return useContext(ComponentContext);
}
