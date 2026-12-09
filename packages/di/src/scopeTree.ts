import { DiScopeNotRegisteredError } from './errors';
import type { Scope } from './scope';

/** Tracks registered scope IDs and a parent-to-children index for O(subtree) scope disposal. */
export class DiScopeTree {
  private readonly scopes = new Set<string>();

  private readonly children = new Map<string, Set<string>>();

  get size(): number {
    return this.scopes.size;
  }

  register(scope: Scope): void {
    this.scopes.add(scope.scopeId);

    for (let current: Scope | undefined = scope; current?.parentScope; current = current.parentScope) {
      const parentId = current.parentScope.scopeId;
      let childSet = this.children.get(parentId);

      if (!childSet) {
        childSet = new Set();
        this.children.set(parentId, childSet);
      }

      if (childSet.has(current.scopeId)) {
        break;
      }

      childSet.add(current.scopeId);
    }
  }

  assertRegistered(scope: Scope): void {
    if (!this.scopes.has(scope.scopeId)) {
      throw new DiScopeNotRegisteredError(scope);
    }
  }

  collectSubtree(rootScopeId: string): string[] {
    const collected: string[] = [rootScopeId];

    for (let i = 0; i < collected.length; i += 1) {
      const childSet = this.children.get(collected[i]);

      if (childSet) {
        for (const childId of childSet) {
          collected.push(childId);
        }
      }
    }

    return collected;
  }

  removeSubtree(scope: Scope): string[] {
    const disposedIds = this.collectSubtree(scope.scopeId);

    if (scope.parentScope) {
      const siblings = this.children.get(scope.parentScope.scopeId);

      if (siblings) {
        siblings.delete(scope.scopeId);

        if (siblings.size === 0) {
          this.children.delete(scope.parentScope.scopeId);
        }
      }
    }

    for (const id of disposedIds) {
      this.scopes.delete(id);
      this.children.delete(id);
    }

    return disposedIds;
  }

  clear(): void {
    this.scopes.clear();
    this.children.clear();
  }

  cloneInto(target: DiScopeTree): void {
    for (const scopeId of this.scopes) {
      target.scopes.add(scopeId);
    }

    for (const [parentId, childSet] of this.children.entries()) {
      target.children.set(parentId, new Set(childSet));
    }
  }
}
