import type { TConstructable } from './constructable';
import { DiGetByTokenFatalError, DiOutOfScopeError, DiUnknownTokenTypeError } from './errors';
import type { IDiResolutionStep } from './errors';
import { asDependable, asScopable } from './modifiers';
import { GlobalScope, Scope } from './scope';
import { MultiDiToken, SingleDiToken } from './tokens';
import type { TAnyDiToken } from './tokens';

export interface IDependencyResolver {
  getByToken<T>(token: SingleDiToken<T>, scope: Scope): T;
  getManyByToken<T>(token: MultiDiToken<T>, scope: Scope): T[];
}

export interface IHomeScopeRequest {
  readonly token: TAnyDiToken;
  readonly scope: Scope;
  readonly implementation: TConstructable;
  readonly resolutionStack?: readonly IDiResolutionStep[];
}

/** Yields the asked scope, its parents upward, and the implicit global root closing every chain. */
export function* scopeChainOf(scope: Scope): Generator<Scope> {
  const globalRoot = GlobalScope.singleton();
  let sawGlobal = false;

  for (let link: Scope | undefined = scope; link; link = link.parentScope) {
    if (link === globalRoot || link.scopeId === globalRoot.scopeId) {
      sawGlobal = true;
    }

    yield link;
  }

  if (!sawGlobal) {
    yield globalRoot;
  }
}

/**
 * Finds the outermost scope link on `scope`'s chain that satisfies the implementation's declared scope.
 * Uses a direct parent loop with zero generator allocations on the hot path.
 */
export function findHomeScope(scope: Scope, requestedScope: TConstructable<Scope>): Scope | null {
  const globalRoot = GlobalScope.singleton();

  if (scope === globalRoot && requestedScope === GlobalScope) {
    return globalRoot;
  }

  let home: Scope | null = null;
  let sawGlobal = false;

  for (let link: Scope | undefined = scope; link; link = link.parentScope) {
    if (link === globalRoot || link.scopeId === globalRoot.scopeId) {
      sawGlobal = true;
    }

    if (link.inScopeOf(requestedScope)) {
      home = link;
    }
  }

  if (!sawGlobal && globalRoot.inScopeOf(requestedScope)) {
    home = globalRoot;
  }

  return home;
}

/** Finds the home scope for a class implementation or throws `DiOutOfScopeError`. */
export function homeScopeFor(request: IHomeScopeRequest): Scope {
  const RequestedScope = asScopable(request.implementation).__scope;

  if (!RequestedScope) {
    throw new DiGetByTokenFatalError(request.token, request.scope, request.implementation);
  }

  const home = findHomeScope(request.scope, RequestedScope);

  if (!home) {
    throw new DiOutOfScopeError(request.scope, RequestedScope, {
      token: request.token,
      resolutionStack: request.resolutionStack,
      hint: `Service "${request.implementation.name}" requires ${RequestedScope.name}, which is not on the active scope chain.`,
    });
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
  const deps = asDependable(implementation).__constructorDeps;

  if (!deps || deps.length === 0) {
    return [];
  }

  const depsInstances: unknown[] = new Array(deps.length);

  for (let i = 0; i < deps.length; i += 1) {
    const dep = deps[i];

    if (!dep) {
      depsInstances[i] = undefined;
      continue;
    }

    if (SingleDiToken.isSingleToken(dep)) {
      depsInstances[i] = resolver.getByToken(dep, scope);
      continue;
    }

    if (MultiDiToken.isMultiToken(dep)) {
      depsInstances[i] = resolver.getManyByToken(dep, scope);
      continue;
    }

    throw new DiUnknownTokenTypeError(dep, scope);
  }

  return depsInstances;
}
