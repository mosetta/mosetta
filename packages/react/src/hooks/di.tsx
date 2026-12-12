// The react adapter of the DI container: the `di` context instance — one of the binding's two
// contexts (ProvidedContext), living in the root entry with everything that depends on it.
// Beside it, the SCOPE context: every rendered block provides its own scope (a child of the
// parent block's — see BlueprintNodeRenderer), and the hooks resolve tokens FROM that scope,
// so a facility registered for a subtree (a dock panel's tab handle) is found by walking the
// scope chain instead of by wrapping containers.
import { DiContainer, GlobalScope, IWithDi, MultiDiToken, Scope, SingleDiToken } from '@mosetta/di';
import { ReactElement, ReactNode, useCallback, useSyncExternalStore } from 'react';
import { ProvidedContext } from '../utils/ProvidedContext';

const DiContext = new ProvidedContext<DiContainer>('di', { shared: true });

const DiScopeContext = new ProvidedContext<Scope>('diScope', { shared: true });

export function ProvideDi({ di, children }: { children: ReactNode } & IWithDi): ReactElement {
  return <DiContext.Provide value={di}>{children}</DiContext.Provide>;
}

export function ProvideDiScope({ scope, children }: { scope: Scope; children?: ReactNode }): ReactElement {
  return <DiScopeContext.Provide value={scope}>{children}</DiScopeContext.Provide>;
}

/** Returns the active DI container, or null when rendered standalone outside `<ProvideDi>`. */
export function useDiContainerOptional(): DiContainer | null {
  return DiContext.useOptional() ?? null;
}

/** the scope this place of the tree resolves from; outside any provider — the global root */
export function useDiScope(): Scope {
  return DiScopeContext.useOptional() ?? GlobalScope.singleton();
}

export function useDi<T>(token: SingleDiToken<T>, scope?: Scope): T;
export function useDi<T>(token: MultiDiToken<T>, scope?: Scope): T[];
export function useDi<T>(token: SingleDiToken<T> | MultiDiToken<T>, scope?: Scope): T | T[] {
  const di = DiContext.use();
  const contextScope = useDiScope();
  const from = scope ?? contextScope;

  if (SingleDiToken.isSingleToken(token)) {
    return di.getByToken(token, from);
  }

  return di.getManyByToken(token, from);
}

/**
 * Resolve a token that MAY be absent — the cooperation hook: a module that can use a facility of
 * its host (a dock's layout manager, a tab handle) pulls it optionally and simply does nothing
 * when the host provides none. `useDi` throws for a missing token because a required dependency
 * missing is a composition error; an optional integration is not.
 *
 * REACTIVE by construction: the hook subscribes to the container's implementation changes, so a
 * facility registered (or disposed) after the first render reaches the component as a re-render —
 * no mount-order luck involved.
 */
export function useDiOptional<T>(token: SingleDiToken<T>, scope?: Scope): T | null {
  const di = DiContext.use();
  const contextScope = useDiScope();
  const from = scope ?? contextScope;
  const subscribe = useCallback(
    (onChange: () => void) => di.onTokenImplementationChange(token, from, onChange),
    [di, token, from],
  );
  const read = useCallback(
    () => di.tryGetByToken(token, from) ?? null,
    [di, token, from],
  );
  return useSyncExternalStore(subscribe, read, read);
}
