// @distrojs/react/di — the react adapter of the DI container (the former @distrojs/di-client).
// A state singleton like the contexts entry: the di context must exist exactly once. Built on
// the ONE context wrapper (ProvidedContext) — a bare relative import on purpose: the context
// barrel imports this entry back (PreviewContext reads DI), and the factory must not ride that
// cycle.
import { DiContainer, IWithDi, MultiDiToken, SingleDiToken } from '@distrojs/di';
import { ReactNode } from 'react';
import { ProvidedContext } from './context/providedContext';

const DiContext = new ProvidedContext<DiContainer>('di');

export function ProvideDi({ di, children }: { children: ReactNode } & IWithDi) {
  return <DiContext.Provide value={di}>{children}</DiContext.Provide>;
}

export function useDi<T>(token: SingleDiToken<T>): T;
export function useDi<T>(token: MultiDiToken<T>): T[];
export function useDi<T>(token: SingleDiToken<T> | MultiDiToken<T>): T | T[] {
  const di = DiContext.use();

  if (SingleDiToken.isSingleToken(token)) {
    return di.getByToken(token);
  }

  return di.getManyByToken(token);
}
