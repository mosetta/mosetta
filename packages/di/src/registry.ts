import { IWithConstructor, TConstructable } from './constructable';
import { DiMultiService, DiScope, DiService } from './decorators';
import {
  DiInvalidServiceError,
  DiMultipleImplementationOfSingleTokenError,
  DiMultiTokenImplementationAlreadyRegisteredError,
} from './errors';
import { asTokenable } from './modifiers';
import { GlobalScope, Scope } from './scope';
import { MultiDiToken, SingleDiToken, TAnyDiToken } from './tokens';

export interface IPseudoClassValue {
  readonly __diPseudoClassValue: unknown;
}

/** A value registration bound to a scope instance — resolved along the asked scope's parent chain. */
export interface IScopedImplementation {
  readonly scope: Scope;
  readonly implementation: TConstructable;
}

interface IImplementationListener {
  readonly scope: Scope;
  readonly callback: () => void;
}

export function isPseudoClassValue(value: unknown): value is IPseudoClassValue {
  return value !== null && typeof value === 'object' && '__diPseudoClassValue' in value;
}

export function getConstructorOf<T>(value: T): TConstructable<T> {
  const prototype = Object.getPrototypeOf(value) as IWithConstructor<T>;

  return prototype.constructor;
}

/**
 * Owns DI service registrations (single, multi, and scope-bound values) and notifies
 * subscribers whenever a token's effective implementation changes for a scope.
 */
export class DiServiceRegistry {
  private readonly singleServiceImplementations = new Map<string, TConstructable>();

  private readonly multiServiceImplementations = new Map<string, Set<TConstructable>>();

  /** tokenName → (scopeId → registration): what a scope INSTANCE holds for its subtree */
  private readonly scopedImplementations = new Map<string, Map<string, IScopedImplementation>>();

  private readonly implementationListeners = new Map<string, Set<IImplementationListener>>();

  registerServices(services: readonly TConstructable[]): void {
    for (const service of services) {
      const { __singleTokens, __multiTokens } = asTokenable(service);

      if (!__singleTokens && !__multiTokens) {
        throw new DiInvalidServiceError(service);
      }

      if (__singleTokens) {
        for (const singleToken of __singleTokens) {
          this.registerSingleTokenImplementation(singleToken, service);
        }
      }

      if (__multiTokens) {
        for (const multiTokenName of __multiTokens) {
          this.registerMultiTokenImplementation(multiTokenName, service);
        }
      }
    }
  }

  unregisterServices(services: readonly TConstructable[]): void {
    for (const service of services) {
      const { __singleTokens, __multiTokens } = asTokenable(service);

      if (!__singleTokens && !__multiTokens) {
        throw new DiInvalidServiceError(service);
      }

      if (__singleTokens) {
        for (const singleToken of __singleTokens) {
          this.singleServiceImplementations.delete(singleToken);
          this.notifyImplementationChange(singleToken, null);
        }
      }

      if (__multiTokens) {
        for (const multiTokenName of __multiTokens) {
          this.getMultiImplementations(multiTokenName).delete(service);
          this.notifyImplementationChange(multiTokenName, null);
        }
      }
    }
  }

  registerScopedValue<T>(diToken: SingleDiToken<T>, value: T, scope: Scope): void {
    const tokenName = diToken.singleTokenName;
    const legacy = this.singleServiceImplementations.get(tokenName);

    if (legacy) {
      throw new DiMultipleImplementationOfSingleTokenError(tokenName, legacy.name);
    }

    let byScope = this.scopedImplementations.get(tokenName);

    if (!byScope) {
      byScope = new Map();
      this.scopedImplementations.set(tokenName, byScope);
    }

    const taken = byScope.get(scope.scopeId);

    if (taken) {
      throw new DiMultipleImplementationOfSingleTokenError(tokenName, taken.implementation.name);
    }

    byScope.set(scope.scopeId, {
      scope,
      implementation: this.createValueImplementation(value, scope, diToken),
    });
    this.notifyImplementationChange(tokenName, scope.scopeId);
  }

  registerMultiValue<T>(multiDiToken: MultiDiToken<T>, value: T, scope: Scope): void {
    this.registerMultiTokenImplementation(
      multiDiToken.multiTokenName,
      this.createValueImplementation(value, scope, multiDiToken),
    );
  }

  getSingleImplementation(tokenName: string): TConstructable | undefined {
    return this.singleServiceImplementations.get(tokenName);
  }

  hasSingleImplementation(tokenName: string): boolean {
    return this.singleServiceImplementations.has(tokenName);
  }

  getScopedImplementations(tokenName: string): Map<string, IScopedImplementation> | undefined {
    return this.scopedImplementations.get(tokenName);
  }

  getMultiImplementations(multiDiTokenName: string): Set<TConstructable> {
    let set = this.multiServiceImplementations.get(multiDiTokenName);

    if (!set) {
      set = new Set<TConstructable>();
      this.multiServiceImplementations.set(multiDiTokenName, set);
    }

    return set;
  }

  onTokenImplementationChange(token: TAnyDiToken, scope: Scope, callback: () => void): () => void {
    const tokenName = SingleDiToken.isSingleToken(token) ? token.singleTokenName : token.multiTokenName;
    let listeners = this.implementationListeners.get(tokenName);

    if (!listeners) {
      listeners = new Set();
      this.implementationListeners.set(tokenName, listeners);
    }

    const listener: IImplementationListener = { scope, callback };
    listeners.add(listener);

    return () => {
      listeners.delete(listener);
    };
  }

  disposeScopeRegistrations(scopeId: string): void {
    // registrations of the scope and its descendants die with it (descendant scope ids embed
    // every ancestor id — see Scope.generateScopeId), and whoever watched the tokens learns
    for (const [tokenName, byScope] of [...this.scopedImplementations]) {
      for (const registeredScopeId of [...byScope.keys()]) {
        if (registeredScopeId.includes(scopeId)) {
          byScope.delete(registeredScopeId);
          this.notifyImplementationChange(tokenName, registeredScopeId);
        }
      }

      if (byScope.size === 0) {
        this.scopedImplementations.delete(tokenName);
      }
    }
  }

  clear(): void {
    this.singleServiceImplementations.clear();
    this.multiServiceImplementations.clear();
    this.scopedImplementations.clear();
    this.implementationListeners.clear();
  }

  cloneInto(target: DiServiceRegistry): void {
    for (const [tokenName, implementation] of this.singleServiceImplementations.entries()) {
      target.singleServiceImplementations.set(tokenName, implementation);
    }

    for (const [tokenName, implementations] of this.multiServiceImplementations.entries()) {
      target.multiServiceImplementations.set(tokenName, new Set(implementations));
    }

    for (const [tokenName, byScope] of this.scopedImplementations.entries()) {
      target.scopedImplementations.set(tokenName, new Map(byScope));
    }
  }

  private registerSingleTokenImplementation(singleToken: string, service: TConstructable): void {
    const otherImplementation = this.singleServiceImplementations.get(singleToken);

    if (otherImplementation) {
      throw new DiMultipleImplementationOfSingleTokenError(singleToken, otherImplementation.name);
    }

    const scoped = this.scopedImplementations.get(singleToken);

    if (scoped?.size) {
      const [first] = scoped.values();

      throw new DiMultipleImplementationOfSingleTokenError(singleToken, first.implementation.name);
    }

    this.singleServiceImplementations.set(singleToken, service);
    this.notifyImplementationChange(singleToken, null);
  }

  private registerMultiTokenImplementation(multiTokenName: string, service: TConstructable): void {
    const implementations = this.getMultiImplementations(multiTokenName);

    if (implementations.has(service)) {
      throw new DiMultiTokenImplementationAlreadyRegisteredError(multiTokenName, service);
    }

    implementations.add(service);
    this.notifyImplementationChange(multiTokenName, null);
  }

  private notifyImplementationChange(tokenName: string, atScopeId: string | null): void {
    const listeners = this.implementationListeners.get(tokenName);

    if (!listeners) {
      return;
    }

    const globalId = GlobalScope.singleton().scopeId;

    for (const { scope, callback } of [...listeners]) {
      // a change at scope S affects a listener whose chain passes through S — descendant scope
      // ids embed every ancestor id, so the check is a substring; null marks a scope-independent
      // (class registry) change, and the global root sits on every chain by construction
      if (atScopeId === null || atScopeId === globalId || scope.scopeId.includes(atScopeId)) {
        callback();
      }
    }
  }

  private createValueImplementation(
    value: unknown,
    scope: Scope,
    token: TAnyDiToken,
  ): TConstructable {
    const pseudoClass = function (): IPseudoClassValue {
      return { __diPseudoClassValue: value };
    } as unknown as TConstructable;

    if (SingleDiToken.isSingleToken(token)) {
      DiService(token)(pseudoClass);
    } else {
      DiMultiService(token)(pseudoClass);
    }

    DiScope(getConstructorOf(scope))(pseudoClass);

    return pseudoClass;
  }
}
