import type { TConstructable } from './constructable';
import { DiMultiTokenImplementationAlreadyRegisteredError } from './errors';
import { addToIndexedSet, removeFromIndexedSet } from './registryTypes';
import type {
  IClassRegistrationEntry,
  TMultiRegistrationEntry,
  TScopedRegistrationEntry,
} from './registryTypes';
import type { Scope } from './scope';

/** Manages multi-token class, value, and factory registrations with O(disposed) scope indexing. */
export class DiMultiRegistry {
  private readonly entries = new Map<string, Set<TMultiRegistrationEntry>>();

  private readonly classIndex = new Map<string, Map<TConstructable, IClassRegistrationEntry>>();

  private readonly byScope = new Map<string, Map<string, Set<TScopedRegistrationEntry>>>();

  registerClass(tokenName: string, entry: IClassRegistrationEntry): void {
    let classMap = this.classIndex.get(tokenName);

    if (classMap?.has(entry.implementation)) {
      throw new DiMultiTokenImplementationAlreadyRegisteredError(tokenName, entry.implementation);
    }

    if (!classMap) {
      classMap = new Map();
      this.classIndex.set(tokenName, classMap);
    }

    classMap.set(entry.implementation, entry);
    addToIndexedSet(this.entries, tokenName, entry);
  }

  unregisterClass(tokenName: string, service: TConstructable): boolean {
    const classMap = this.classIndex.get(tokenName);
    const existing = classMap?.get(service);

    if (!classMap || !existing) {
      return false;
    }

    classMap.delete(service);

    if (classMap.size === 0) {
      this.classIndex.delete(tokenName);
    }

    removeFromIndexedSet(this.entries, tokenName, existing);

    return true;
  }

  registerScoped(tokenName: string, entry: TScopedRegistrationEntry): void {
    addToIndexedSet(this.entries, tokenName, entry);
    this.indexByScope(entry.scope.scopeId, tokenName, entry);
  }

  get(tokenName: string): ReadonlySet<TMultiRegistrationEntry> | undefined {
    return this.entries.get(tokenName);
  }

  allEntries(): IterableIterator<[string, Set<TMultiRegistrationEntry>]> {
    return this.entries.entries();
  }

  disposeScope(scopeId: string): string[] {
    const byToken = this.byScope.get(scopeId);

    if (!byToken) {
      return [];
    }

    this.byScope.delete(scopeId);
    const affectedTokens: string[] = [];

    for (const [tokenName, entries] of byToken.entries()) {
      const tokenSet = this.entries.get(tokenName);

      if (tokenSet) {
        for (const entry of entries) {
          tokenSet.delete(entry);
        }

        if (tokenSet.size === 0) {
          this.entries.delete(tokenName);
        }
      }

      affectedTokens.push(tokenName);
    }

    return affectedTokens;
  }

  clearToken(tokenName: string, scope?: Scope): boolean {
    if (scope) {
      return this.clearScopedToken(tokenName, scope.scopeId);
    }

    const entries = this.entries.get(tokenName);

    if (!entries) {
      return false;
    }

    this.entries.delete(tokenName);
    this.classIndex.delete(tokenName);

    for (const entry of entries) {
      if (entry.kind !== 'class') {
        this.unindexTokenFromScope(entry.scope.scopeId, tokenName);
      }
    }

    return true;
  }

  clear(): void {
    this.entries.clear();
    this.classIndex.clear();
    this.byScope.clear();
  }

  cloneInto(target: DiMultiRegistry): void {
    for (const [tokenName, entries] of this.entries.entries()) {
      target.entries.set(tokenName, new Set(entries));

      for (const entry of entries) {
        if (entry.kind === 'class') {
          let classMap = target.classIndex.get(tokenName);

          if (!classMap) {
            classMap = new Map();
            target.classIndex.set(tokenName, classMap);
          }

          classMap.set(entry.implementation, entry);
        } else {
          target.indexByScope(entry.scope.scopeId, tokenName, entry);
        }
      }
    }
  }

  private indexByScope(scopeId: string, tokenName: string, entry: TScopedRegistrationEntry): void {
    let byToken = this.byScope.get(scopeId);

    if (!byToken) {
      byToken = new Map();
      this.byScope.set(scopeId, byToken);
    }

    addToIndexedSet(byToken, tokenName, entry);
  }

  private clearScopedToken(tokenName: string, scopeId: string): boolean {
    const byToken = this.byScope.get(scopeId);
    const entries = byToken?.get(tokenName);

    if (!byToken || !entries) {
      return false;
    }

    this.unindexTokenFromScope(scopeId, tokenName);
    const tokenSet = this.entries.get(tokenName);

    if (tokenSet) {
      for (const entry of entries) {
        tokenSet.delete(entry);
      }

      if (tokenSet.size === 0) {
        this.entries.delete(tokenName);
      }
    }

    return true;
  }

  private unindexTokenFromScope(scopeId: string, tokenName: string): void {
    const byToken = this.byScope.get(scopeId);

    if (!byToken) {
      return;
    }

    byToken.delete(tokenName);

    if (byToken.size === 0) {
      this.byScope.delete(scopeId);
    }
  }
}
