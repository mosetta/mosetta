import type { TConstructable } from './constructable';
import type { DiInstanceStore } from './instanceStore';
import { asDependable, asScopable } from './modifiers';
import type { DiServiceRegistry } from './registry';
import type { IClassRegistrationEntry, TScopedRegistrationEntry } from './registryTypes';
import { findHomeScope } from './resolver';
import { GlobalScope, Scope } from './scope';
import { MultiDiToken, parseDiTokenName, SingleDiToken } from './tokens';

export type TDiRegistrationKind = 'class' | 'value' | 'factory';

export type TDiTokenCardinality = 'single' | 'multi';

export interface IDiDependencyEdge {
  readonly tokenName: string;
  readonly packageName: string;
  readonly cardinality: TDiTokenCardinality;
}

export interface IDiTokenRegistrationSnapshot {
  readonly tokenName: string;
  readonly packageName: string;
  readonly tokenPath: string;
  readonly cardinality: TDiTokenCardinality;
  readonly kind: TDiRegistrationKind;
  readonly scopeName: string;
  readonly scopeId?: string;
  readonly source: string;
  readonly dependencies: readonly IDiDependencyEdge[];
  readonly instantiated: boolean;
}

export interface IDiContainerSnapshot {
  readonly scopeCount: number;
  readonly tokens: readonly IDiTokenRegistrationSnapshot[];
}

export function splitTokenName(tokenName: string): { readonly packageName: string; readonly tokenPath: string } {
  const parsed = parseDiTokenName(tokenName);

  return parsed ?? { packageName: '', tokenPath: tokenName };
}

export function isScopedEntryVisible(entryScope: Scope, askScope?: Scope): boolean {
  if (!askScope) {
    return true;
  }

  const globalId = GlobalScope.singleton().scopeId;

  return entryScope.scopeId === globalId || askScope.isDescendantOf(entryScope.scopeId);
}

function dependenciesOf(implementation: TConstructable): IDiDependencyEdge[] {
  const deps = asDependable(implementation).__constructorDeps;

  if (!deps) {
    return [];
  }

  const edges: IDiDependencyEdge[] = [];

  for (const dep of deps) {
    if (!dep) {
      continue;
    }

    if (SingleDiToken.isSingleToken(dep)) {
      edges.push({ tokenName: dep.singleTokenName, packageName: dep.packageName, cardinality: 'single' });
    } else if (MultiDiToken.isMultiToken(dep)) {
      edges.push({ tokenName: dep.multiTokenName, packageName: dep.packageName, cardinality: 'multi' });
    }
  }

  return edges;
}

function snapshotClassEntry(options: {
  readonly tokenName: string;
  readonly cardinality: TDiTokenCardinality;
  readonly entry: IClassRegistrationEntry;
  readonly instances: DiInstanceStore;
  readonly scope?: Scope;
}): IDiTokenRegistrationSnapshot | null {
  const declaredScope = asScopable(options.entry.implementation).__scope ?? GlobalScope;
  let instanceScopeId: string | undefined;

  if (options.scope) {
    const home = findHomeScope(options.scope, declaredScope);

    if (!home) {
      return null;
    }

    instanceScopeId = options.cardinality === 'single' ? home.scopeId : options.scope.scopeId;
  }

  const { packageName, tokenPath } = splitTokenName(options.tokenName);

  return {
    tokenName: options.tokenName,
    packageName,
    tokenPath,
    cardinality: options.cardinality,
    kind: 'class',
    scopeName: Scope.getFullScopeNameOf(declaredScope),
    source: options.entry.source,
    dependencies: dependenciesOf(options.entry.implementation),
    instantiated: options.instances.isInstantiated(
      options.tokenName,
      options.entry.implementation,
      instanceScopeId,
    ),
  };
}

function snapshotScopedEntry(options: {
  readonly tokenName: string;
  readonly cardinality: TDiTokenCardinality;
  readonly entry: TScopedRegistrationEntry;
  readonly instances: DiInstanceStore;
  readonly scope?: Scope;
}): IDiTokenRegistrationSnapshot | null {
  if (!isScopedEntryVisible(options.entry.scope, options.scope)) {
    return null;
  }

  const { packageName, tokenPath } = splitTokenName(options.tokenName);
  const instantiated = options.entry.kind === 'value'
    ? true
    : options.instances.isInstantiated(options.tokenName, options.entry, options.entry.scope.scopeId);

  return {
    tokenName: options.tokenName,
    packageName,
    tokenPath,
    cardinality: options.cardinality,
    kind: options.entry.kind,
    scopeName: options.entry.scope.fullScopeName,
    scopeId: options.entry.scope.scopeId,
    source: options.entry.source,
    dependencies: [],
    instantiated,
  };
}

/** Builds a read-only structural snapshot of all registrations without instantiating services. */
export function inspectContainer(options: {
  readonly registry: DiServiceRegistry;
  readonly instances: DiInstanceStore;
  readonly scopeCount: number;
  readonly scope?: Scope;
}): IDiContainerSnapshot {
  const tokens: IDiTokenRegistrationSnapshot[] = [];

  for (const [tokenName, entry] of options.registry.entriesSingleClasses()) {
    const item = snapshotClassEntry({ tokenName, cardinality: 'single', entry, instances: options.instances, scope: options.scope });

    if (item) {
      tokens.push(item);
    }
  }

  for (const [tokenName, byScope] of options.registry.entriesScopedSingles()) {
    for (const entry of byScope.values()) {
      const item = snapshotScopedEntry({ tokenName, cardinality: 'single', entry, instances: options.instances, scope: options.scope });

      if (item) {
        tokens.push(item);
      }
    }
  }

  for (const [tokenName, entries] of options.registry.entriesMulti()) {
    for (const entry of entries) {
      const item = entry.kind === 'class'
        ? snapshotClassEntry({ tokenName, cardinality: 'multi', entry, instances: options.instances, scope: options.scope })
        : snapshotScopedEntry({ tokenName, cardinality: 'multi', entry, instances: options.instances, scope: options.scope });

      if (item) {
        tokens.push(item);
      }
    }
  }

  tokens.sort((a, b) => a.tokenName.localeCompare(b.tokenName)
    || a.cardinality.localeCompare(b.cardinality)
    || a.source.localeCompare(b.source));

  return { scopeCount: options.scopeCount, tokens };
}
