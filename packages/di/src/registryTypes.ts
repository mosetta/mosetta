import type { TConstructable, IWithConstructor } from './constructable';
import type { DiContainer } from './container';
import { GlobalScope, Scope } from './scope';

export type TDiFactory<T = unknown> = (di: DiContainer, scope: Scope) => T;

export interface IRegisterTokenOptions {
  readonly scope?: Scope;
  readonly source?: string;
}

export interface INormalizedRegisterTarget {
  readonly scope: Scope;
  readonly source?: string;
}

export interface IClassRegistrationEntry {
  readonly kind: 'class';
  readonly implementation: TConstructable;
  readonly source: string;
}

export interface IScopedValueEntry {
  readonly kind: 'value';
  readonly value: unknown;
  readonly scope: Scope;
  readonly source: string;
}

export interface IScopedFactoryEntry {
  readonly kind: 'factory';
  readonly factory: TDiFactory<unknown>;
  readonly scope: Scope;
  readonly source: string;
}

export type TScopedRegistrationEntry = IScopedValueEntry | IScopedFactoryEntry;

export type TMultiRegistrationEntry = IClassRegistrationEntry | TScopedRegistrationEntry;

export function getConstructorOf<T>(value: T): TConstructable<T> {
  const prototype = Object.getPrototypeOf(value) as IWithConstructor<T>;

  return prototype.constructor;
}

export function isScopeLike(value: unknown): value is Scope {
  return value !== null
    && typeof value === 'object'
    && 'scopeId' in value
    && typeof (value as { readonly scopeId?: unknown }).scopeId === 'string';
}

export function normalizeRegisterTarget(
  scopeOrOptions?: Scope | IRegisterTokenOptions,
): INormalizedRegisterTarget {
  if (!scopeOrOptions) {
    return { scope: GlobalScope.singleton() };
  }

  if (isScopeLike(scopeOrOptions)) {
    return { scope: scopeOrOptions };
  }

  return {
    scope: scopeOrOptions.scope ?? GlobalScope.singleton(),
    source: scopeOrOptions.source,
  };
}

export function createValueEntry(value: unknown, target: INormalizedRegisterTarget): IScopedValueEntry {
  return { kind: 'value', value, scope: target.scope, source: target.source ?? 'value' };
}

export function createFactoryEntry<T>(
  factory: TDiFactory<T>,
  target: INormalizedRegisterTarget,
): IScopedFactoryEntry {
  return {
    kind: 'factory',
    factory,
    scope: target.scope,
    source: target.source ?? (factory.name || 'factory'),
  };
}

export function addToIndexedSet<K, V>(index: Map<K, Set<V>>, key: K, value: V): void {
  let set = index.get(key);

  if (!set) {
    set = new Set();
    index.set(key, set);
  }

  set.add(value);
}

export function removeFromIndexedSet<K, V>(index: Map<K, Set<V>>, key: K, value: V): void {
  const set = index.get(key);

  if (!set) {
    return;
  }

  set.delete(value);

  if (set.size === 0) {
    index.delete(key);
  }
}
