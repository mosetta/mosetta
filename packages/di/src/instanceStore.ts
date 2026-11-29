import { TConstructable } from './constructable';
import { DiCircularDependencyError } from './errors';
import { ObjectIdStorage } from './objectIdStorage';
import { Scope } from './scope';

export interface IDisposable {
  dispose(): unknown;
}

const INSTANCE_ID_SEPARATOR = '->';

/**
 * Stores instantiated DI services keyed by `(scopeId, tokenName, implementationId)`,
 * tracks in-progress instantiations for circular dependency detection, and disposes instances.
 */
export class DiInstanceStore {
  private readonly objectIdStorage = new ObjectIdStorage();

  private readonly serviceInstances = new Map<string, unknown>();

  private readonly inProgress = new Set<string>();

  getInstanceId(tokenName: string, scope: Scope, implementation: TConstructable): string {
    return `${scope.scopeId}${INSTANCE_ID_SEPARATOR}${tokenName}${INSTANCE_ID_SEPARATOR}${this.getImplementationId(implementation)}`;
  }

  has(id: string): boolean {
    return this.serviceInstances.has(id);
  }

  get(id: string): unknown {
    return this.serviceInstances.get(id);
  }

  set(id: string, instance: unknown): void {
    this.serviceInstances.set(id, instance);
  }

  assertNotInProgress(implementation: TConstructable, scope: Scope): void {
    const implementationId = this.getImplementationId(implementation);

    if (this.inProgress.has(implementationId)) {
      throw new DiCircularDependencyError(implementation, scope);
    }
  }

  runTracked<T>(implementation: TConstructable, factory: () => T): T {
    const implementationId = this.getImplementationId(implementation);
    this.inProgress.add(implementationId);

    try {
      return factory();
    } finally {
      this.inProgress.delete(implementationId);
    }
  }

  disposeByScope(scopeId: string): void {
    for (const instanceId of [...this.serviceInstances.keys()]) {
      if (instanceId.includes(scopeId)) {
        this.deleteInstance(instanceId);
      }
    }
  }

  disposeAll(): void {
    for (const service of this.serviceInstances.values()) {
      if (this.isDisposable(service)) {
        service.dispose();
      }
    }

    this.serviceInstances.clear();
    this.inProgress.clear();
  }

  cloneInto(target: DiInstanceStore): void {
    for (const [key, value] of this.serviceInstances.entries()) {
      target.serviceInstances.set(key, value);
    }
  }

  private getImplementationId(implementation: TConstructable): string {
    return this.objectIdStorage.getObjectId(implementation, implementation.name);
  }

  private deleteInstance(instanceId: string): void {
    const instance = this.serviceInstances.get(instanceId);

    if (this.isDisposable(instance)) {
      instance.dispose();
    }

    this.serviceInstances.delete(instanceId);
  }

  private isDisposable(target: unknown): target is IDisposable {
    return target instanceof Object
      && 'dispose' in target
      && typeof target.dispose === 'function';
  }
}
