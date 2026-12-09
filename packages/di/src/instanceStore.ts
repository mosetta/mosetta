import type { TConstructable } from './constructable';
import { DiCircularDependencyError } from './errors';
import type { IDiResolutionStep } from './errors';
import type { Scope } from './scope';

export interface IDisposable {
  dispose(): unknown;
}

export interface IInstanceKey {
  readonly scopeId: string;
  readonly tokenName: string;
  readonly key: object;
}

export interface ITrackedResolution {
  readonly key: object;
  readonly step: IDiResolutionStep;
  readonly scope: Scope;
  readonly implementation?: TConstructable;
}

function isDisposable(target: unknown): target is IDisposable {
  return target !== null
    && typeof target === 'object'
    && 'dispose' in target
    && typeof (target as { readonly dispose?: unknown }).dispose === 'function';
}

function disposeMapValues(tokenMap: Map<string, Map<object, unknown>>): void {
  for (const entries of tokenMap.values()) {
    for (const instance of entries.values()) {
      if (isDisposable(instance)) {
        instance.dispose();
      }
    }
  }
}

/**
 * Stores cached DI instances indexed by `scopeId -> tokenName -> entryKey` for O(1) lookups
 * and O(disposed) scope teardown, while tracking active resolution stacks for cycle reporting.
 */
export class DiInstanceStore {
  private readonly byScope = new Map<string, Map<string, Map<object, unknown>>>();

  private readonly inProgress = new Map<object, number>();

  private readonly resolutionStack: IDiResolutionStep[] = [];

  has(scopeId: string, tokenName: string, key: object): boolean {
    return this.byScope.get(scopeId)?.get(tokenName)?.has(key) ?? false;
  }

  get(scopeId: string, tokenName: string, key: object): unknown {
    return this.byScope.get(scopeId)?.get(tokenName)?.get(key);
  }

  set(target: IInstanceKey, instance: unknown): void {
    let tokenMap = this.byScope.get(target.scopeId);

    if (!tokenMap) {
      tokenMap = new Map();
      this.byScope.set(target.scopeId, tokenMap);
    }

    let entryMap = tokenMap.get(target.tokenName);

    if (!entryMap) {
      entryMap = new Map();
      tokenMap.set(target.tokenName, entryMap);
    }

    entryMap.set(target.key, instance);
  }

  isInstantiated(tokenName: string, key: object, scopeId?: string): boolean {
    if (scopeId !== undefined) {
      return this.has(scopeId, tokenName, key);
    }

    for (const tokenMap of this.byScope.values()) {
      if (tokenMap.get(tokenName)?.has(key)) {
        return true;
      }
    }

    return false;
  }

  getResolutionStack(): readonly IDiResolutionStep[] {
    return this.resolutionStack;
  }

  runTracked<T>(tracked: ITrackedResolution, factory: () => T): T {
    const startIdx = this.inProgress.get(tracked.key);

    if (startIdx !== undefined) {
      const cycle = [...this.resolutionStack.slice(startIdx), tracked.step];

      throw new DiCircularDependencyError(tracked.scope, {
        implementation: tracked.implementation,
        source: tracked.step.source,
        cycle,
      });
    }

    const index = this.resolutionStack.length;
    this.resolutionStack.push(tracked.step);
    this.inProgress.set(tracked.key, index);

    try {
      return factory();
    } finally {
      this.resolutionStack.pop();
      this.inProgress.delete(tracked.key);
    }
  }

  disposeByScopes(scopeIds: Iterable<string>): void {
    for (const scopeId of scopeIds) {
      const tokenMap = this.byScope.get(scopeId);

      if (!tokenMap) {
        continue;
      }

      this.byScope.delete(scopeId);
      disposeMapValues(tokenMap);
    }
  }

  evictToken(tokenName: string, scopeIds?: Iterable<string>): void {
    if (scopeIds) {
      for (const scopeId of scopeIds) {
        this.evictTokenFromScope(scopeId, tokenName);
      }

      return;
    }

    for (const scopeId of [...this.byScope.keys()]) {
      this.evictTokenFromScope(scopeId, tokenName);
    }
  }

  disposeAll(): void {
    const snapshots = [...this.byScope.values()];
    this.byScope.clear();
    this.inProgress.clear();
    this.resolutionStack.length = 0;

    for (const tokenMap of snapshots) {
      disposeMapValues(tokenMap);
    }
  }

  cloneInto(target: DiInstanceStore): void {
    for (const [scopeId, tokenMap] of this.byScope.entries()) {
      const copiedTokenMap = new Map<string, Map<object, unknown>>();

      for (const [tokenName, entryMap] of tokenMap.entries()) {
        copiedTokenMap.set(tokenName, new Map(entryMap));
      }

      target.byScope.set(scopeId, copiedTokenMap);
    }
  }

  private evictTokenFromScope(scopeId: string, tokenName: string): void {
    const tokenMap = this.byScope.get(scopeId);
    const entryMap = tokenMap?.get(tokenName);

    if (!tokenMap || !entryMap) {
      return;
    }

    tokenMap.delete(tokenName);

    if (tokenMap.size === 0) {
      this.byScope.delete(scopeId);
    }

    for (const instance of entryMap.values()) {
      if (isDisposable(instance)) {
        instance.dispose();
      }
    }
  }
}
