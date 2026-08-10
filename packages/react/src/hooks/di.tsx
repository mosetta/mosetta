// The react adapter of the DI container: the `di` context instance — one of the binding's two
// contexts (ProvidedContext), living in the root entry with everything that depends on it.
import { DiContainer, IWithDi, MultiDiToken, SingleDiToken } from '@distrojs/di';
import { ReactNode } from 'react';
import { ProvidedContext } from '../utils/ProvidedContext';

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

/**
 * Resolve a token that MAY be absent — the cooperation hook: a module that can use a facility of
 * its host (a dock's layout manager, a tab handle) pulls it optionally and simply does nothing
 * when the host provides none. `useDi` throws for a missing token because a required dependency
 * missing is a composition error; an optional integration is not.
 */
export function useDiOptional<T>(token: SingleDiToken<T>): T | null {
  const di = DiContext.use();
  return di.hasByToken(token) ? di.getByToken(token) : null;
}
