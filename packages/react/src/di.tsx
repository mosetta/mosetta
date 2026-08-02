// @distrojs/react/di — the react adapter of the DI container (the former @distrojs/di-client).
// A state singleton like the contexts entry: DiContext must exist exactly once.
import { DiContainer, IWithDi, MultiDiToken, SingleDiToken } from '@distrojs/di';
import { createContext, ReactNode, useContext } from 'react';

const DiContext = createContext<DiContainer>(undefined!);

export function ProvideDi({ di, children }: { children: ReactNode } & IWithDi) {
  return <DiContext value={di}>{children}</DiContext>;
}

export function useDi<T>(token: SingleDiToken<T>): T;
export function useDi<T>(token: MultiDiToken<T>): T[];
export function useDi<T>(token: SingleDiToken<T> | MultiDiToken<T>): T | T[] {
  const di = useContext(DiContext);

  if (SingleDiToken.isSingleToken(token)) {
    return di.getByToken(token);
  }

  return di.getManyByToken(token);
}

