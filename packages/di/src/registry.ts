import type { TConstructable } from './constructable';
import { DiInvalidServiceError, DiMultipleImplementationOfSingleTokenError } from './errors';
import { DiListenerStore } from './listenerStore';
import { asTokenable } from './modifiers';
import { DiMultiRegistry } from './multiRegistry';
import { addToIndexedSet, removeFromIndexedSet } from './registryTypes';
import type {
  IClassRegistrationEntry,
  TMultiRegistrationEntry,
  TScopedRegistrationEntry,
} from './registryTypes';
import { GlobalScope, Scope } from './scope';
import { SingleDiToken } from './tokens';
import type { TAnyDiToken } from './tokens';

/**
 * Owns DI service, value, and factory registrations indexed by token and scope for O(1) lookup
 * and O(disposed) teardown, and notifies reactive listeners on effective changes.
 */
export class DiServiceRegistry {
  private readonly singleClasses = new Map<string, IClassRegistrationEntry>();

  private readonly scopedSingles = new Map<string, Map<string, TScopedRegistrationEntry>>();

  private readonly scopedSingleTokensByScope = new Map<string, Set<string>>();

  private readonly multi = new DiMultiRegistry();

  private readonly listeners = new DiListenerStore();

  registerServices(services: readonly TConstructable[]): void {
    for (const service of services) {
      const { __singleTokens, __multiTokens } = asTokenable(service);

      if (!__singleTokens && !__multiTokens) {
        throw new DiInvalidServiceError(service);
      }

      const entry: IClassRegistrationEntry = {
        kind: 'class',
        implementation: service,
        source: service.name || '<anonymous class>',
      };

      if (__singleTokens) {
        for (const tokenName of __singleTokens) {
          this.registerSingleClass(tokenName, entry);
        }
      }

      if (__multiTokens) {
        for (const tokenName of __multiTokens) {
          this.multi.registerClass(tokenName, entry);
          this.listeners.notify(tokenName, null);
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
        for (const tokenName of __singleTokens) {
          if (this.singleClasses.get(tokenName)?.implementation === service) {
            this.singleClasses.delete(tokenName);
            this.listeners.notify(tokenName, null);
          }
        }
      }

      if (__multiTokens) {
        for (const tokenName of __multiTokens) {
          if (this.multi.unregisterClass(tokenName, service)) {
            this.listeners.notify(tokenName, null);
          }
        }
      }
    }
  }

  registerScopedEntry(tokenName: string, entry: TScopedRegistrationEntry): void {
    const existingClass = this.singleClasses.get(tokenName);

    if (existingClass) {
      throw new DiMultipleImplementationOfSingleTokenError(tokenName, existingClass.source, entry.source);
    }

    const byScope = this.getOrCreateScopedMap(tokenName);
    const taken = byScope.get(entry.scope.scopeId);

    if (taken) {
      throw new DiMultipleImplementationOfSingleTokenError(tokenName, taken.source, entry.source);
    }

    byScope.set(entry.scope.scopeId, entry);
    addToIndexedSet(this.scopedSingleTokensByScope, entry.scope.scopeId, tokenName);
    this.listeners.notify(tokenName, entry.scope.scopeId);
  }

  replaceScopedEntry(tokenName: string, entry: TScopedRegistrationEntry): void {
    if (entry.scope.scopeId === GlobalScope.singleton().scopeId) {
      this.singleClasses.delete(tokenName);
    }

    const byScope = this.getOrCreateScopedMap(tokenName);
    byScope.set(entry.scope.scopeId, entry);
    addToIndexedSet(this.scopedSingleTokensByScope, entry.scope.scopeId, tokenName);
    this.listeners.notify(tokenName, entry.scope.scopeId);
  }

  registerMultiScopedEntry(tokenName: string, entry: TScopedRegistrationEntry): void {
    this.multi.registerScoped(tokenName, entry);
    this.listeners.notify(tokenName, entry.scope.scopeId);
  }

  clearToken(token: TAnyDiToken, scope?: Scope): void {
    if (SingleDiToken.isSingleToken(token)) {
      this.clearSingleToken(token.singleTokenName, scope);

      return;
    }

    if (this.multi.clearToken(token.multiTokenName, scope)) {
      this.listeners.notify(token.multiTokenName, scope ? scope.scopeId : null);
    }
  }

  getSingleClass(tokenName: string): IClassRegistrationEntry | undefined {
    return this.singleClasses.get(tokenName);
  }

  hasSingleClass(tokenName: string): boolean {
    return this.singleClasses.has(tokenName);
  }

  getScopedSingles(tokenName: string): Map<string, TScopedRegistrationEntry> | undefined {
    return this.scopedSingles.get(tokenName);
  }

  getMultiEntries(tokenName: string): ReadonlySet<TMultiRegistrationEntry> | undefined {
    return this.multi.get(tokenName);
  }

  entriesSingleClasses(): IterableIterator<[string, IClassRegistrationEntry]> {
    return this.singleClasses.entries();
  }

  entriesScopedSingles(): IterableIterator<[string, Map<string, TScopedRegistrationEntry>]> {
    return this.scopedSingles.entries();
  }

  entriesMulti(): IterableIterator<[string, Set<TMultiRegistrationEntry>]> {
    return this.multi.allEntries();
  }

  onTokenImplementationChange(token: TAnyDiToken, scope: Scope, callback: () => void): () => void {
    return this.listeners.subscribe(token, scope, callback);
  }

  getListenerBucketCount(): number {
    return this.listeners.bucketCount;
  }

  disposeScopeRegistrations(scopeIds: Iterable<string>): void {
    for (const scopeId of scopeIds) {
      this.disposeScopedSinglesFor(scopeId);

      for (const tokenName of this.multi.disposeScope(scopeId)) {
        this.listeners.notify(tokenName, scopeId);
      }
    }
  }

  clear(): void {
    this.singleClasses.clear();
    this.scopedSingles.clear();
    this.scopedSingleTokensByScope.clear();
    this.multi.clear();
    this.listeners.clear();
  }

  cloneInto(target: DiServiceRegistry): void {
    for (const [tokenName, entry] of this.singleClasses.entries()) {
      target.singleClasses.set(tokenName, entry);
    }

    for (const [tokenName, byScope] of this.scopedSingles.entries()) {
      target.scopedSingles.set(tokenName, new Map(byScope));

      for (const scopeId of byScope.keys()) {
        addToIndexedSet(target.scopedSingleTokensByScope, scopeId, tokenName);
      }
    }

    this.multi.cloneInto(target.multi);
  }

  private getOrCreateScopedMap(tokenName: string): Map<string, TScopedRegistrationEntry> {
    let byScope = this.scopedSingles.get(tokenName);

    if (!byScope) {
      byScope = new Map();
      this.scopedSingles.set(tokenName, byScope);
    }

    return byScope;
  }

  private registerSingleClass(tokenName: string, entry: IClassRegistrationEntry): void {
    const existingClass = this.singleClasses.get(tokenName);

    if (existingClass) {
      throw new DiMultipleImplementationOfSingleTokenError(tokenName, existingClass.source, entry.source);
    }

    const scoped = this.scopedSingles.get(tokenName);

    if (scoped?.size) {
      const [first] = scoped.values();

      throw new DiMultipleImplementationOfSingleTokenError(tokenName, first.source, entry.source);
    }

    this.singleClasses.set(tokenName, entry);
    this.listeners.notify(tokenName, null);
  }

  private disposeScopedSinglesFor(scopeId: string): void {
    const tokens = this.scopedSingleTokensByScope.get(scopeId);

    if (!tokens) {
      return;
    }

    this.scopedSingleTokensByScope.delete(scopeId);

    for (const tokenName of tokens) {
      const byScope = this.scopedSingles.get(tokenName);

      if (!byScope) {
        continue;
      }

      byScope.delete(scopeId);

      if (byScope.size === 0) {
        this.scopedSingles.delete(tokenName);
      }

      this.listeners.notify(tokenName, scopeId);
    }
  }

  private clearSingleToken(tokenName: string, scope?: Scope): void {
    if (scope) {
      const byScope = this.scopedSingles.get(tokenName);

      if (byScope?.delete(scope.scopeId)) {
        if (byScope.size === 0) {
          this.scopedSingles.delete(tokenName);
        }

        removeFromIndexedSet(this.scopedSingleTokensByScope, scope.scopeId, tokenName);
        this.listeners.notify(tokenName, scope.scopeId);
      }

      if (scope.scopeId === GlobalScope.singleton().scopeId && this.singleClasses.delete(tokenName)) {
        this.listeners.notify(tokenName, null);
      }

      return;
    }

    const hadClass = this.singleClasses.delete(tokenName);
    const byScope = this.scopedSingles.get(tokenName);

    if (byScope) {
      this.scopedSingles.delete(tokenName);

      for (const scopeId of byScope.keys()) {
        removeFromIndexedSet(this.scopedSingleTokensByScope, scopeId, tokenName);
      }
    }

    if (hadClass || byScope) {
      this.listeners.notify(tokenName, null);
    }
  }
}
