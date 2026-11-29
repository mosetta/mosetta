import { AppError } from '@mosetta/core';
import { TConstructable } from './constructable';
import {
  DiCircularDependencyError,
  DiOutOfScopeError,
  DiScopeNotRegisteredError,
  DiTokenNotFoundError,
} from './errors';
import { DiInstanceStore, IDisposable } from './instanceStore';
import { DiServiceRegistry, getConstructorOf, isPseudoClassValue } from './registry';
import { homeScopeFor, isImplementationInScope, resolveConstructorDeps, scopeChainOf } from './resolver';
import { GlobalScope, Scope } from './scope';
import { MultiDiToken, SingleDiToken, TAnyDiToken } from './tokens';

export type { IDisposable } from './instanceStore';

export interface IWithDi {
  readonly di: DiContainer;
}

export const DI_CONTAINER_TOKEN = new SingleDiToken<DiContainer>('DI_CONTAINER_TOKEN');

export const DI_CURRENT_SCOPE_TOKEN = new SingleDiToken<Scope>('DI_CURRENT_SCOPE_TOKEN');

/** Scoped dependency-injection container coordinating registrations, scopes, and cached instances. */
export class DiContainer implements IDisposable {
  private readonly registry = new DiServiceRegistry();

  private readonly instances = new DiInstanceStore();

  private readonly scopes = new Set<string>();

  constructor() {
    this.registerScope(GlobalScope.singleton());
  }

  registerScope<T extends Scope>(scope: T): void {
    this.scopes.add(scope.scopeId);
  }

  disposeScope(scope: Scope): void {
    this.scopes.delete(scope.scopeId);

    for (const otherScope of [...this.scopes]) {
      if (otherScope.includes(scope.scopeId)) {
        this.scopes.delete(otherScope);
      }
    }

    this.instances.disposeByScope(scope.scopeId);
    this.registry.disposeScopeRegistrations(scope.scopeId);
  }

  getByToken<T>(
    token: SingleDiToken<T>,
    scope: Scope = GlobalScope.singleton(),
  ): T {
    this.validateScopeRegistered(scope);

    if (DI_CONTAINER_TOKEN.isMe(token)) {
      return this as unknown as T;
    }

    if (DI_CURRENT_SCOPE_TOKEN.isMe(token)) {
      return scope as unknown as T;
    }

    try {
      return this.getSingleTokenImplementation(token, scope) as T;
    } catch (error) {
      if (AppError.isAppError<DiCircularDependencyError>(error, 'DI_CIRCULAR_DEPENDENCY')) {
        error.addTokenToPath(token);
      }

      throw error;
    }
  }

  getManyByToken<T>(
    token: MultiDiToken<T>,
    scope: Scope = GlobalScope.singleton(),
  ): T[] {
    this.validateScopeRegistered(scope);

    try {
      return this.getManyTokenImplementation(token, scope) as T[];
    } catch (error) {
      if (AppError.isAppError<DiCircularDependencyError>(error, 'DI_CIRCULAR_DEPENDENCY')) {
        error.addTokenToPath(token);
      }

      throw error;
    }
  }

  // registration-presence check WITHOUT instantiation (lazy slice wiring asks
  // "already ensured?" — getByToken would construct services as a side effect)
  hasByToken<T>(token: SingleDiToken<T>, scope: Scope = GlobalScope.singleton()): boolean {
    const byScope = this.registry.getScopedImplementations(token.singleTokenName);

    if (byScope?.size) {
      for (const link of scopeChainOf(scope)) {
        if (byScope.has(link.scopeId)) {
          return true;
        }
      }
    }

    return this.registry.hasSingleImplementation(token.singleTokenName);
  }

  /**
   * Reactivity: the callback fires whenever a registration that can affect resolving `token`
   * FROM `scope` appears or disappears — a register on the scope's chain, an unregister, a
   * scope disposal taking registrations along. No payload: the subscriber re-resolves and
   * decides what changed. Returns the unsubscribe.
   */
  onTokenImplementationChange(token: TAnyDiToken, scope: Scope, callback: () => void): () => void {
    return this.registry.onTokenImplementationChange(token, scope, callback);
  }

  registerServices(...services: Array<TConstructable>): void {
    this.registry.registerServices(services);
  }

  unregisterServices(...services: Array<TConstructable>): void {
    this.registry.unregisterServices(services);
  }

  /**
   * A value registration is bound to the scope INSTANCE: it resolves for that scope and its
   * descendants (the parent chain), and for nobody else — two sibling scopes may each hold their
   * own value under the same token. The default scope is the global root, which every chain ends
   * at, so a default registration is visible everywhere — the pre-scoping behaviour.
   */
  registerValueOfToken<T>(
    diToken: SingleDiToken<T>,
    value: T,
    scope: Scope = GlobalScope.singleton(),
  ): void {
    this.validateScopeRegistered(scope);
    this.registry.registerScopedValue(diToken, value, scope);
  }

  registerValueOfMultiToken<T>(
    multiDiToken: MultiDiToken<T>,
    value: T,
    scope: Scope = GlobalScope.singleton(),
  ): void {
    this.validateScopeRegistered(scope);
    this.registry.registerMultiValue(multiDiToken, value, scope);
  }

  dispose(): void {
    this.instances.disposeAll();
    this.registry.clear();
    this.scopes.clear();
  }

  clone(): DiContainer {
    const newContainer = new DiContainer();

    this.instances.cloneInto(newContainer.instances);
    this.registry.cloneInto(newContainer.registry);

    for (const scope of this.scopes) {
      newContainer.scopes.add(scope);
    }

    return newContainer;
  }

  private validateScopeRegistered(scope: Scope): void {
    if (!this.scopes.has(scope.scopeId)) {
      throw new DiScopeNotRegisteredError(scope);
    }
  }

  private getSingleTokenImplementation(
    token: SingleDiToken<unknown>,
    scope: Scope,
  ): unknown {
    // scoped registrations first: the nearest link of the chain wins (a child shadows its parent)
    const byScope = this.registry.getScopedImplementations(token.singleTokenName);

    if (byScope?.size) {
      for (const link of scopeChainOf(scope)) {
        const entry = byScope.get(link.scopeId);

        if (entry) {
          return this.instantiateAt(token.singleTokenName, entry.implementation, link);
        }
      }

      if (!this.registry.hasSingleImplementation(token.singleTokenName)) {
        // registered, but on nobody's chain from here — out of scope, not "unknown token"
        const [first] = byScope.values();

        throw new DiOutOfScopeError(scope, getConstructorOf(first.scope));
      }
    }

    const implementation = this.registry.getSingleImplementation(token.singleTokenName);

    if (!implementation) {
      throw new DiTokenNotFoundError(token, scope);
    }

    // the instance lives at the outermost chain link satisfying the declared scope: a
    // globally-declared service stays ONE instance no matter which registered scope asks
    const home = homeScopeFor(token, scope, implementation);

    return this.instantiateAt(token.singleTokenName, implementation, home);
  }

  private getManyTokenImplementation(
    token: MultiDiToken<unknown>,
    scope: Scope,
  ): unknown[] {
    const resolved: unknown[] = [];
    const implementations = this.registry.getMultiImplementations(token.multiTokenName);

    for (const implementation of implementations) {
      if (!isImplementationInScope(scope, implementation)) {
        continue;
      }

      resolved.push(this.instantiateAt(token.multiTokenName, implementation, scope));
    }

    return resolved;
  }

  private instantiateAt(tokenName: string, implementation: TConstructable, scope: Scope): unknown {
    const id = this.instances.getInstanceId(tokenName, scope, implementation);

    this.instances.assertNotInProgress(implementation, scope);

    if (this.instances.has(id)) {
      return this.instances.get(id);
    }

    const instance = this.instances.runTracked(implementation, () => {
      const depsInstances = resolveConstructorDeps(this, implementation, scope);
      const created = new implementation(...depsInstances);

      return isPseudoClassValue(created) ? created.__diPseudoClassValue : created;
    });

    this.instances.set(id, instance);

    return instance;
  }
}
