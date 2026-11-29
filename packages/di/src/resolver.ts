import { TConstructable } from './constructable';
import { DiGetByTokenFatalError, DiOutOfScopeError, DiUnknownTokenTypeError } from './errors';
import { asDependable, asScopable } from './modifiers';
import { GlobalScope, Scope } from './scope';
import { MultiDiToken, SingleDiToken, TAnyDiToken } from './tokens';

export interface IDependencyResolver {
  getByToken<T>(token: SingleDiToken<T>, scope: Scope): T;
  getManyByToken<T>(token: MultiDiToken<T>, scope: Scope): T[];
}

/** Yields the asked scope, its parents upward, and the implicit global root closing every chain. */
export function* scopeChainOf(scope: Scope): Generator<Scope> {
  const globalRoot = GlobalScope.singleton();
  let sawGlobal = false;

  for (let link: Scope | undefined = scope; link; link = link.parentScope) {
    if (link === globalRoot) {
      sawGlobal = true;
    }

    yield link;
  }

  if (!sawGlobal) {
    yield globalRoot;
  }
}

/** Finds the outermost scope link on `scope`'s chain that satisfies the implementation's declared scope. */
export function homeScopeFor(token: TAnyDiToken, scope: Scope, implementation: TConstructable): Scope {
  const RequestedScope = asScopable(implementation).__scope;

  if (!RequestedScope) {
    throw new DiGetByTokenFatalError(token, scope, implementation);
  }

  let home: Scope | null = null;

  for (const link of scopeChainOf(scope)) {
    if (link.inScopeOf(RequestedScope)) {
      home = link;
    }
  }

  if (!home) {
    throw new DiOutOfScopeError(scope, RequestedScope);
  }

  return home;
}

/** Returns whether an implementation's declared scope covers `scope` without throwing on mismatch. */
export function isImplementationInScope(scope: Scope, implementation: TConstructable): boolean {
  const requestedScope = asScopable(implementation).__scope;

  return Boolean(requestedScope && scope.inScopeOf(requestedScope));
}

/** Resolves all `@DiInject` / `@DiMultiInject` constructor dependencies of `implementation`. */
export function resolveConstructorDeps(
  resolver: IDependencyResolver,
  implementation: TConstructable,
  scope: Scope,
): unknown[] {
  const deps = asDependable(implementation).__constructorDeps ?? [];
  const depsInstances: unknown[] = [];

  for (const dep of deps) {
    if (!dep) {
      depsInstances.push(undefined);
      continue;
    }

    if (SingleDiToken.isSingleToken(dep)) {
      depsInstances.push(resolver.getByToken(dep, scope));
      continue;
    }

    if (MultiDiToken.isMultiToken(dep)) {
      depsInstances.push(resolver.getManyByToken(dep, scope));
      continue;
    }

    throw new DiUnknownTokenTypeError(dep, scope);
  }

  return depsInstances;
}
