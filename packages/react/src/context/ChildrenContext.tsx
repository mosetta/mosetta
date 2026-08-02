import { createContext, ReactNode, useContext } from 'react';
import { IWithChildren } from '../commonModels';

export interface IProvidedChild {
  readonly slot: string;
  readonly child: ReactNode;
}

export interface IWithProvidedChildren {
  readonly providedChildren: IProvidedChild[];
}

const ChildrenContext = createContext<IProvidedChild[]>(undefined!);

export function ProvideChildren({
  children,
  providedChildren,
}: IWithChildren & IWithProvidedChildren) {
  return (
    <ChildrenContext.Provider value={providedChildren}>
      {children}
    </ChildrenContext.Provider>
  );
}

export function useChildren(slot: string = 'default') {
  return useContext(ChildrenContext)
    .filter(c => c.slot === slot)
    .map(c => c.child);
}
