// deep import ON PURPOSE: the core ROOT barrel re-exports the client layer,
// which imports @distrojs/di back — the ./errors leaf keeps the file graph acyclic
import { AppError } from '@distrojs/core';
import { Constructable, IWithConstructor } from './constructable';
import { DiMultiService, DiScope, DiService } from './decorators';
import {
  DiCircularDependencyError,
  DiGetByTokenFatalError,
  DiInvalidServiceError,
  DiMultipleImplementationOfSingleTokenError,
  DiMultiTokenImplementationAlreadyRegisteredError,
  DiOutOfScopeError,
  DiScopeNotRegisteredError,
  DiTokenNotFoundError,
  DiUnknownTokenTypeError,
} from './errors';
import { asDependable, asScopable, asTokenable } from './modifiers';
import { ObjectIdStorage } from './objectIdStorage';
import { GlobalScope, Scope } from './scope';
import { AnyDiToken, MultiDiToken, SingleDiToken } from './tokens';

interface IPseudoClassValue {
  readonly __diPseudoClassValue: unknown;
}

export interface IDisposable {
  dispose(): unknown;
}

export interface IWithDi {
  readonly di: DiContainer;
}

export const DI_CONTAINER_TOKEN = new SingleDiToken<DiContainer>('DI_CONTAINER_TOKEN');

export const DI_CURRENT_SCOPE_TOKEN = new SingleDiToken<Scope>('DI_CURRENT_SCOPE_TOKEN');

// TODO: circular deps trace
// TODO: deps visualization
// TODO: optional deps
// TODO: scope init/destroy cycle
// TODO: store instances in scoped Maps
// TODO: async services
// TODO: declare deps implementations(modules like di programming)
export class DiContainer implements IDisposable {
  private readonly separator = '->';

  private readonly objectIdStorage = new ObjectIdStorage();

  private readonly serviceInstances = new Map<string, unknown>();

  private readonly singleServiceImplementations = new Map<string, Constructable>();

  private readonly multiServiceImplementations = new Map<string, Set<Constructable>>();

  private readonly scopes = new Set<string>();

  private readonly inProgress = new Set<string>();

  constructor() {
    this.registerScope(GlobalScope.singleton());
  }

  registerScope<T extends Scope>(scope: T) {
    this.scopes.add(scope.scopeId);
  }

  disposeScope(scope: Scope) {
    this.scopes.delete(scope.scopeId);
    const iterableScopesCopy = [...this.scopes];

    for (const otherScope of iterableScopesCopy) {
      if (otherScope.includes(scope.scopeId)) {
        this.scopes.delete(otherScope);
      }
    }

    const instanceIds = this.getAllInstanceIds();

    for (const instanceId of instanceIds) {
      if (instanceId.includes(scope.scopeId)) {
        this.deleteInstance(instanceId);
      }
    }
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
  hasByToken<T>(token: SingleDiToken<T>): boolean {
    return this.singleServiceImplementations.has(token.singleTokenName);
  }

  registerServices(...services: Array<Constructable>) {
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
        for (let multiTokenName of __multiTokens) {
          this.registerMultiTokenImplementation(multiTokenName, service);
        }
      }
    }
  }

  unregisterServices(...services: Array<Constructable>) {
    for (const service of services) {
      const { __singleTokens, __multiTokens } = asTokenable(service);

      if (!__singleTokens && !__multiTokens) {
        throw new DiInvalidServiceError(service);
      }

      if (__singleTokens) {
        for (const singleToken of __singleTokens) {
          this.singleServiceImplementations.delete(singleToken);
        }
      }

      if (__multiTokens) {
        for (const multiTokenName of __multiTokens) {
          this.getImplementationsOfMultiToken(multiTokenName).delete(service);
        }
      }
    }
  }

  registerValueOfToken<T>(
    diToken: SingleDiToken<T>,
    value: T,
    scope: Scope = GlobalScope.singleton(),
  ): void {
    this.validateScopeRegistered(scope);
    this.registerSingleTokenImplementation(
      diToken.singleTokenName,
      this.createValueImplementation(value, scope, diToken),
    );
  }

  registerValueOfMultiToken<T>(
    multiDiToken: MultiDiToken<T>,
    value: T,
    scope: Scope = GlobalScope.singleton(),
  ): void {
    this.validateScopeRegistered(scope);
    this.registerMultiTokenImplementation(
      multiDiToken.multiTokenName,
      this.createValueImplementation(value, scope, multiDiToken),
    );
  }

  dispose() {
    for (const service of this.serviceInstances.values()) {
      if (this.isDisposable(service)) {
        service.dispose();
      }
    }

    this.serviceInstances.clear();
    this.singleServiceImplementations.clear();
    this.multiServiceImplementations.clear();
    this.scopes.clear();
    this.inProgress.clear();
  }

  clone() {
    const newContainer = new DiContainer();

    this.cloneMap(this.serviceInstances, newContainer.serviceInstances);
    this.cloneMap(this.singleServiceImplementations, newContainer.singleServiceImplementations);

    for (let [tokenName, implementations] of this.multiServiceImplementations.entries()) {
      newContainer.multiServiceImplementations.set(tokenName, this.cloneSet(implementations));
    }

    for (const scope of this.scopes) {
      newContainer.scopes.add(scope);
    }

    return newContainer;
  }

  private getAllInstanceIds() {
    return [...this.serviceInstances.keys()];
  }

  private deleteInstance(instanceId: string) {
    const instance = this.getInstanceById(instanceId);

    if (this.isDisposable(instance)) {
      instance.dispose();
    }

    this.serviceInstances.delete(instanceId);
  }

  private validateScopeRegistered(scope: Scope) {
    if (!this.scopes.has(scope.scopeId)) {
      throw new DiScopeNotRegisteredError(scope);
    }
  }

  private registerSingleTokenImplementation(singleToken: string, service: Constructable) {
    const otherImplementation = this.getImplementationByToken(singleToken);

    if (otherImplementation) {
      throw new DiMultipleImplementationOfSingleTokenError(singleToken, otherImplementation.name);
    }

    this.singleServiceImplementations.set(singleToken, service);
  }

  private registerMultiTokenImplementation(multiTokenName: string, service: Constructable) {
    const implementations = this.getImplementationsOfMultiToken(multiTokenName);

    if (implementations.has(service)) {
      throw new DiMultiTokenImplementationAlreadyRegisteredError(multiTokenName, service);
    }

    implementations.add(service);
  }

  private cloneMap<T>(from: Map<string, T>, to: Map<string, T>) {
    for (const [key, value] of from.entries()) {
      to.set(key, value);
    }
  }

  private cloneSet<T>(from: Set<T>): Set<T> {
    return new Set(from);
  }

  private validateCircularDependency({
    scope,
    implementation,
  }: {
    scope: Scope,
    implementation: Constructable
  }) {
    const implementationId = this.getImplementationId(implementation);

    if (this.inProgress.has(implementationId)) {
      throw new DiCircularDependencyError(implementation, scope);
    }
  }

  private getImplementationByToken(tokenName: string) {
    return this.singleServiceImplementations.get(tokenName);
  }

  private getSingleTokenImplementation(
    token: SingleDiToken<unknown>,
    scope: Scope,
  ): unknown {
    const implementation = this.getImplementationByToken(token.singleTokenName);

    if (!implementation) {
      throw new DiTokenNotFoundError(token, scope);
    }

    const id = this.getInstanceId(token.singleTokenName, scope, implementation);

    this.validateCircularDependency({
      scope,
      implementation,
    });

    const existingValue = this.getInstanceById(id);

    if (existingValue) {
      return existingValue;
    }

    this.validateScope(token, scope, implementation);

    const instance = this.createInstanceOf(implementation, scope);

    this.setInstanceById(id, instance);

    return instance;
  }

  private validateScope(token: AnyDiToken, scope: Scope, implementation: Constructable) {
    const RequestedScope = asScopable(implementation).__scope!;

    if (!RequestedScope) {
      throw new DiGetByTokenFatalError(token, scope, implementation);
    }

    if (!scope.inScopeOf(RequestedScope)) {
      throw new DiOutOfScopeError(scope, RequestedScope);
    }
  }

  private setInstanceById(id: string, instance: unknown) {
    this.serviceInstances.set(id, instance);
  }

  private getManyTokenImplementation(
    token: MultiDiToken<unknown>,
    scope: Scope = GlobalScope.singleton(),
  ): unknown[] {
    const instances: unknown[] = [];
    const implementations = this.getImplementationsOfMultiToken(token.multiTokenName);

    for (const implementation of implementations) {
      try {
        this.validateScope(token, scope, implementation);
      } catch {
        continue;
      }

      const id = this.getInstanceId(token.multiTokenName, scope, implementation);
      const existingInstance = this.getInstanceById(id);

      if (existingInstance) {
        instances.push(existingInstance);
      } else {
        this.validateCircularDependency({
          scope,
          implementation,
        });

        const instance = this.createInstanceOf(implementation, scope);

        this.setInstanceById(id, instance);

        instances.push(instance);
      }
    }

    return instances;
  }

  private isPseudoClassInstance(value: unknown): value is IPseudoClassValue {
    type ConstrainedKey<T, K extends keyof T> = K;

    const key: ConstrainedKey<IPseudoClassValue, '__diPseudoClassValue'> = '__diPseudoClassValue';

    return !!value && typeof value === 'object' && key in value;
  }

  private getInstanceById(id: string): unknown {
    const instance = this.serviceInstances.get(id);

    if (this.isPseudoClassInstance(instance)) {
      return instance.__diPseudoClassValue;
    }

    return instance;
  }

  private getImplementationId(implementation: Constructable) {
    return this.objectIdStorage.getObjectId(implementation, implementation.name);
  }

  private getInstanceId(tokenName: string, scope: Scope, implementation: Constructable) {
    return `${scope.scopeId}${this.separator}${tokenName}${this.separator}${this.getImplementationId(implementation)}`;
  }

  private isDisposable(target: unknown): target is IDisposable {
    return target instanceof Object
      && 'dispose' in target
      && typeof target.dispose === 'function';
  }

  private getConstructorOf<T>(value: T): Constructable<T> {
    const prototype = Object.getPrototypeOf(value) as IWithConstructor<T>;

    return prototype.constructor;
  }

  private createValueImplementation(
    value: unknown,
    scope: Scope,
    token: AnyDiToken,
  ): Constructable {
    const pseudoClass = function () {
      return { __diPseudoClassValue: value } as IPseudoClassValue;
    } as unknown as Constructable;

    if (SingleDiToken.isSingleToken(token)) {
      DiService(token)(pseudoClass);
    } else {
      DiMultiService(token)(pseudoClass);
    }

    DiScope(this.getConstructorOf(scope))(pseudoClass);

    return pseudoClass;
  }

  private createInstanceOf(implementation: Constructable, scope: Scope): unknown {
    const implementationId = this.getImplementationId(implementation);

    this.inProgress.add(implementationId);

    try {
      const depsInstances = this.getDepsOfToken(implementation, scope);
      const instance = new implementation(...depsInstances);

      if (this.isPseudoClassInstance(instance)) {
        return instance.__diPseudoClassValue;
      }

      return instance;
    } finally {
      this.inProgress.delete(implementationId);
    }
  }

  private getDepsOfToken(implementation: Constructable, scope: Scope) {
    const deps = asDependable(implementation).__constructorDeps ?? [];
    const depsInstances: unknown[] = [];

    for (const dep of deps) {
      if (!dep) {
        depsInstances.push(undefined);
        continue;
      }

      if (SingleDiToken.isSingleToken(dep)) {
        depsInstances.push(this.getByToken(dep, scope));
        continue;
      }

      if (MultiDiToken.isMultiToken(dep)) {
        depsInstances.push(this.getManyByToken(dep, scope));
        continue;
      }

      throw new DiUnknownTokenTypeError(dep, scope);
    }

    return depsInstances;
  }

  private getImplementationsOfMultiToken(multiDiTokenName: string) {
    let set = this.multiServiceImplementations.get(multiDiTokenName);

    if (!set) {
      set = new Set<Constructable>();
      this.multiServiceImplementations.set(multiDiTokenName, set);
    }

    return set;
  }
}
