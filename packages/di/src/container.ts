import type { TConstructable } from './constructable';
import { DiContainerResolver, findScopedEntry } from './containerResolver';
import { DiValidationError } from './errors';
import { inspectContainer } from './inspector';
import type { IDiContainerSnapshot } from './inspector';
import { DiInstanceStore } from './instanceStore';
import type { IDisposable } from './instanceStore';
import { DiServiceRegistry } from './registry';
import { createFactoryEntry, createValueEntry, normalizeRegisterTarget } from './registryTypes';
import type { IRegisterTokenOptions, TDiFactory } from './registryTypes';
import { GlobalScope, Scope } from './scope';
import { DiScopeTree } from './scopeTree';
import { SingleDiToken } from './tokens';
import type { MultiDiToken, TAnyDiToken } from './tokens';
import { validateContainer } from './validator';
import type { IDiValidationResult } from './validator';

export type { IDisposable } from './instanceStore';
export type {
  IDiContainerSnapshot,
  IDiDependencyEdge,
  IDiTokenRegistrationSnapshot,
  TDiRegistrationKind,
  TDiTokenCardinality,
} from './inspector';
export type {
  IDiValidationIssue,
  IDiValidationResult,
  TDiValidationIssueKind,
} from './validator';
export type { IRegisterTokenOptions, TDiFactory } from './registryTypes';

export interface IWithDi {
  readonly di: DiContainer;
}

export const DI_CONTAINER_TOKEN = new SingleDiToken<DiContainer>('@mosetta/di/container');

export const DI_CURRENT_SCOPE_TOKEN = new SingleDiToken<Scope>('@mosetta/di/current-scope');

/** Scoped dependency-injection container coordinating registrations, scopes, inspection, and cached instances. */
export class DiContainer implements IDisposable {
  private readonly registry = new DiServiceRegistry();

  private readonly instances = new DiInstanceStore();

  private readonly scopeTree = new DiScopeTree();

  private readonly resolver: DiContainerResolver;

  constructor() {
    this.resolver = new DiContainerResolver(this, this.registry, this.instances);
    this.registerScope(GlobalScope.singleton());
  }

  registerScope<T extends Scope>(scope: T): void {
    this.scopeTree.register(scope);
  }

  disposeScope(scope: Scope): void {
    const disposedIds = this.scopeTree.removeSubtree(scope);

    this.instances.disposeByScopes(disposedIds);
    this.registry.disposeScopeRegistrations(disposedIds);
  }

  getByToken<T>(token: SingleDiToken<T>, scope: Scope = GlobalScope.singleton()): T {
    this.scopeTree.assertRegistered(scope);

    if (DI_CONTAINER_TOKEN.isMe(token)) {
      return this as unknown as T;
    }

    if (DI_CURRENT_SCOPE_TOKEN.isMe(token)) {
      return scope as unknown as T;
    }

    return this.resolver.resolveSingleRequired(token, scope) as T;
  }

  /**
   * Resolves `token` from `scope`, returning `undefined` when no registration is visible from
   * `scope` instead of throwing `DiTokenNotFoundError`. Errors thrown by constructors, factories,
   * or circular dependencies are still propagated.
   */
  tryGetByToken<T>(token: SingleDiToken<T>, scope: Scope = GlobalScope.singleton()): T | undefined {
    this.scopeTree.assertRegistered(scope);

    if (DI_CONTAINER_TOKEN.isMe(token)) {
      return this as unknown as T;
    }

    if (DI_CURRENT_SCOPE_TOKEN.isMe(token)) {
      return scope as unknown as T;
    }

    return this.resolver.tryResolveSingle(token, scope) as T | undefined;
  }

  getManyByToken<T>(token: MultiDiToken<T>, scope: Scope = GlobalScope.singleton()): T[] {
    this.scopeTree.assertRegistered(scope);

    return this.resolver.resolveMany(token, scope) as T[];
  }

  hasByToken<T>(token: SingleDiToken<T>, scope: Scope = GlobalScope.singleton()): boolean {
    const byScope = this.registry.getScopedSingles(token.singleTokenName);

    if (byScope?.size && findScopedEntry(byScope, scope)) {
      return true;
    }

    return this.registry.hasSingleClass(token.singleTokenName);
  }

  onTokenImplementationChange(token: TAnyDiToken, scope: Scope, callback: () => void): () => void {
    return this.registry.onTokenImplementationChange(token, scope, callback);
  }

  registerServices(...services: Array<TConstructable>): void {
    this.registry.registerServices(services);
  }

  unregisterServices(...services: Array<TConstructable>): void {
    this.registry.unregisterServices(services);
  }

  registerValueOfToken<T>(
    diToken: SingleDiToken<T>,
    value: T,
    scopeOrOptions?: Scope | IRegisterTokenOptions,
  ): void {
    const target = normalizeRegisterTarget(scopeOrOptions);
    this.scopeTree.assertRegistered(target.scope);
    this.registry.registerScopedEntry(diToken.singleTokenName, createValueEntry(value, target));
  }

  registerValueOfMultiToken<T>(
    multiDiToken: MultiDiToken<T>,
    value: T,
    scopeOrOptions?: Scope | IRegisterTokenOptions,
  ): void {
    const target = normalizeRegisterTarget(scopeOrOptions);
    this.scopeTree.assertRegistered(target.scope);
    this.registry.registerMultiScopedEntry(multiDiToken.multiTokenName, createValueEntry(value, target));
  }

  /** Registers a lazy factory cached per scope instance, supporting `IDisposable` and provenance. */
  registerFactory<T>(
    diToken: SingleDiToken<T>,
    factory: TDiFactory<T>,
    scopeOrOptions?: Scope | IRegisterTokenOptions,
  ): void {
    const target = normalizeRegisterTarget(scopeOrOptions);
    this.scopeTree.assertRegistered(target.scope);
    this.registry.registerScopedEntry(diToken.singleTokenName, createFactoryEntry(factory, target));
  }

  /** Registers a lazy multi-token factory cached per scope instance, supporting `IDisposable`. */
  registerMultiFactory<T>(
    multiDiToken: MultiDiToken<T>,
    factory: TDiFactory<T>,
    scopeOrOptions?: Scope | IRegisterTokenOptions,
  ): void {
    const target = normalizeRegisterTarget(scopeOrOptions);
    this.scopeTree.assertRegistered(target.scope);
    this.registry.registerMultiScopedEntry(multiDiToken.multiTokenName, createFactoryEntry(factory, target));
  }

  /** Replaces an existing single-token registration with a value and evicts stale cached instances. */
  replaceValueOfToken<T>(
    diToken: SingleDiToken<T>,
    value: T,
    scopeOrOptions?: Scope | IRegisterTokenOptions,
  ): void {
    const target = normalizeRegisterTarget(scopeOrOptions);
    this.scopeTree.assertRegistered(target.scope);
    this.evictForReplacement(diToken.singleTokenName, target.scope);
    this.registry.replaceScopedEntry(diToken.singleTokenName, createValueEntry(value, target));
  }

  /** Replaces an existing single-token registration with a lazy factory and evicts stale instances. */
  replaceFactory<T>(
    diToken: SingleDiToken<T>,
    factory: TDiFactory<T>,
    scopeOrOptions?: Scope | IRegisterTokenOptions,
  ): void {
    const target = normalizeRegisterTarget(scopeOrOptions);
    this.scopeTree.assertRegistered(target.scope);
    this.evictForReplacement(diToken.singleTokenName, target.scope);
    this.registry.replaceScopedEntry(diToken.singleTokenName, createFactoryEntry(factory, target));
  }

  /** Removes registrations and evicts cached instances for `token` (in `scope` or globally). */
  clearToken(token: TAnyDiToken, scope?: Scope): void {
    if (scope) {
      this.scopeTree.assertRegistered(scope);
      this.evictForReplacement(token.tokenName, scope);
    } else {
      this.instances.evictToken(token.tokenName);
    }

    this.registry.clearToken(token, scope);
  }

  /** Returns a read-only snapshot of registered tokens, scopes, provenance, and dependencies. */
  inspect(scope?: Scope): IDiContainerSnapshot {
    if (scope) {
      this.scopeTree.assertRegistered(scope);
    }

    return inspectContainer({
      registry: this.registry,
      instances: this.instances,
      scopeCount: this.scopeTree.size,
      scope,
    });
  }

  /** Statically validates the dependency graph without instantiating any services or factories. */
  validate(scope?: Scope): IDiValidationResult {
    if (scope) {
      this.scopeTree.assertRegistered(scope);
    }

    return validateContainer(this.registry, scope);
  }

  /** Runs `validate(scope)` and throws `DiValidationError` when any graph issue is found. */
  assertValid(scope?: Scope): void {
    const result = this.validate(scope);

    if (!result.valid) {
      throw new DiValidationError(result.issues);
    }
  }

  dispose(): void {
    this.instances.disposeAll();
    this.registry.clear();
    this.scopeTree.clear();
  }

  /** Clones registrations, scopes, and existing cached instances into a new container. */
  clone(): DiContainer {
    const newContainer = this.cloneRegistrations();
    this.instances.cloneInto(newContainer.instances);

    return newContainer;
  }

  /** Clones registrations and scopes into a fresh container with an empty instance cache. */
  cloneRegistrations(): DiContainer {
    const newContainer = new DiContainer();
    this.registry.cloneInto(newContainer.registry);
    this.scopeTree.cloneInto(newContainer.scopeTree);

    return newContainer;
  }

  private evictForReplacement(tokenName: string, scope: Scope): void {
    if (scope.scopeId === GlobalScope.singleton().scopeId) {
      this.instances.evictToken(tokenName);

      return;
    }

    this.instances.evictToken(tokenName, this.scopeTree.collectSubtree(scope.scopeId));
  }
}
