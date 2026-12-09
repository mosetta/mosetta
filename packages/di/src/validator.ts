import type { TConstructable } from './constructable';
import { isScopedEntryVisible, splitTokenName } from './inspector';
import { asDependable, asScopable } from './modifiers';
import type { DiServiceRegistry } from './registry';
import { getConstructorOf } from './registryTypes';
import { findHomeScope } from './resolver';
import { GlobalScope, Scope } from './scope';
import { SingleDiToken } from './tokens';
import type { TAnyDiToken } from './tokens';

export type TDiValidationIssueKind = 'missing-dependency' | 'circular-dependency' | 'out-of-scope';

export interface IDiValidationIssue {
  readonly kind: TDiValidationIssueKind;
  readonly tokenName: string;
  readonly packageName: string;
  readonly source: string;
  readonly message: string;
  readonly dependencyTokenName?: string;
  readonly dependencyPackageName?: string;
  readonly cycle?: readonly string[];
  readonly expectedScope?: string;
  readonly actualScope?: string;
}

export interface IDiValidationResult {
  readonly valid: boolean;
  readonly issues: readonly IDiValidationIssue[];
}

const BUILTIN_TOKENS = new Set(['@mosetta/di/container', '@mosetta/di/current-scope']);

interface IGraphNode {
  readonly id: string;
  readonly tokenName: string;
  readonly packageName: string;
  readonly source: string;
  readonly implementation: TConstructable;
  readonly declaredScope: TConstructable<Scope>;
}

function collectGraphNodes(registry: DiServiceRegistry, scope?: Scope): IGraphNode[] {
  const nodes: IGraphNode[] = [];

  for (const [tokenName, entry] of registry.entriesSingleClasses()) {
    const declaredScope = asScopable(entry.implementation).__scope ?? GlobalScope;

    if (scope && !findHomeScope(scope, declaredScope)) {
      continue;
    }

    nodes.push({
      id: `single:${tokenName}:${entry.source}`,
      tokenName,
      packageName: splitTokenName(tokenName).packageName,
      source: entry.source,
      implementation: entry.implementation,
      declaredScope,
    });
  }

  for (const [tokenName, entries] of registry.entriesMulti()) {
    for (const entry of entries) {
      if (entry.kind !== 'class') {
        continue;
      }

      const declaredScope = asScopable(entry.implementation).__scope ?? GlobalScope;

      if (scope && !scope.inScopeOf(declaredScope)) {
        continue;
      }

      nodes.push({
        id: `multi:${tokenName}:${entry.source}`,
        tokenName,
        packageName: splitTokenName(tokenName).packageName,
        source: entry.source,
        implementation: entry.implementation,
        declaredScope,
      });
    }
  }

  return nodes;
}

function validateScopedDependency(options: {
  readonly node: IGraphNode;
  readonly dep: SingleDiToken<unknown>;
  readonly registry: DiServiceRegistry;
  readonly scope?: Scope;
  readonly issues: IDiValidationIssue[];
}): boolean {
  const depName = options.dep.singleTokenName;
  const byScope = options.registry.getScopedSingles(depName);

  if (!byScope?.size) {
    return false;
  }

  const visible = [...byScope.values()].some((entry) => {
    if (options.scope) {
      return isScopedEntryVisible(entry.scope, options.scope);
    }

    return entry.scope.scopeId === GlobalScope.singleton().scopeId
      || Scope.isScopeTypeInScopeOf(options.node.declaredScope, getConstructorOf(entry.scope));
  });

  if (visible) {
    return true;
  }

  if (options.registry.hasSingleClass(depName)) {
    return false;
  }

  const [first] = byScope.values();
  const expectedScope = first.scope.fullScopeName;
  const actualScope = options.scope
    ? options.scope.fullScopeName
    : Scope.getFullScopeNameOf(options.node.declaredScope);

  options.issues.push({
    kind: 'out-of-scope',
    tokenName: options.node.tokenName,
    packageName: options.node.packageName,
    source: options.node.source,
    dependencyTokenName: depName,
    dependencyPackageName: options.dep.packageName,
    expectedScope,
    actualScope,
    message: `${options.node.tokenName} (${options.node.source}) depends on ${depName}, which is registered in scope ${expectedScope} (incompatible with ${actualScope}).`,
  });

  return true;
}

function validateSingleDependency(options: {
  readonly node: IGraphNode;
  readonly dep: SingleDiToken<unknown>;
  readonly registry: DiServiceRegistry;
  readonly scope?: Scope;
  readonly issues: IDiValidationIssue[];
}): void {
  const depName = options.dep.singleTokenName;

  if (BUILTIN_TOKENS.has(depName) || validateScopedDependency(options)) {
    return;
  }

  const singleClass = options.registry.getSingleClass(depName);

  if (!singleClass) {
    options.issues.push({
      kind: 'missing-dependency',
      tokenName: options.node.tokenName,
      packageName: options.node.packageName,
      source: options.node.source,
      dependencyTokenName: depName,
      dependencyPackageName: options.dep.packageName,
      message: `${options.node.tokenName} (${options.node.source}) depends on unregistered token ${depName} (package ${options.dep.packageName}).`,
    });

    return;
  }

  const depDeclaredScope = asScopable(singleClass.implementation).__scope ?? GlobalScope;
  const scopeMatches = options.scope
    ? Boolean(findHomeScope(options.scope, depDeclaredScope))
      && Scope.isScopeTypeInScopeOf(options.node.declaredScope, depDeclaredScope)
    : Scope.isScopeTypeInScopeOf(options.node.declaredScope, depDeclaredScope);

  if (!scopeMatches) {
    const expectedScope = Scope.getFullScopeNameOf(depDeclaredScope);
    const actualScope = Scope.getFullScopeNameOf(options.node.declaredScope);

    options.issues.push({
      kind: 'out-of-scope',
      tokenName: options.node.tokenName,
      packageName: options.node.packageName,
      source: options.node.source,
      dependencyTokenName: depName,
      dependencyPackageName: options.dep.packageName,
      expectedScope,
      actualScope,
      message: `${options.node.tokenName} (${options.node.source}, scope ${actualScope}) depends on ${depName} (${singleClass.source}, requires scope ${expectedScope}).`,
    });
  }
}

function detectStaticCycles(
  nodes: readonly IGraphNode[],
  issues: IDiValidationIssue[],
): void {
  const bySingleToken = new Map<string, IGraphNode>();
  const byMultiToken = new Map<string, IGraphNode[]>();

  for (const node of nodes) {
    if (node.id.startsWith('single:')) {
      bySingleToken.set(node.tokenName, node);
    } else {
      const list = byMultiToken.get(node.tokenName) ?? [];
      list.push(node);
      byMultiToken.set(node.tokenName, list);
    }
  }

  const visited = new Set<string>();
  const active = new Map<TConstructable, number>();
  const stack: IGraphNode[] = [];
  const reportedCycles = new Set<string>();

  function targetsOf(dep: TAnyDiToken | undefined): IGraphNode[] {
    if (!dep) {
      return [];
    }

    if (SingleDiToken.isSingleToken(dep)) {
      const target = bySingleToken.get(dep.singleTokenName);

      return target ? [target] : [];
    }

    return byMultiToken.get(dep.multiTokenName) ?? [];
  }

  function dfs(node: IGraphNode): void {
    const activeIdx = active.get(node.implementation);

    if (activeIdx !== undefined) {
      const cycleNodes = [...stack.slice(activeIdx), node];
      const labels = cycleNodes.map((n) => `${n.tokenName} (${n.source})`);
      const canonical = [...labels.slice(0, -1)].sort().join('|');

      if (!reportedCycles.has(canonical)) {
        reportedCycles.add(canonical);
        issues.push({
          kind: 'circular-dependency',
          tokenName: cycleNodes[0].tokenName,
          packageName: cycleNodes[0].packageName,
          source: cycleNodes[0].source,
          cycle: labels,
          message: `Circular dependency: ${labels.join(' -> ')}`,
        });
      }

      return;
    }

    if (visited.has(node.id)) {
      return;
    }

    active.set(node.implementation, stack.length);
    stack.push(node);

    for (const dep of asDependable(node.implementation).__constructorDeps ?? []) {
      for (const next of targetsOf(dep)) {
        dfs(next);
      }
    }

    stack.pop();
    active.delete(node.implementation);
    visited.add(node.id);
  }

  for (const node of nodes) {
    dfs(node);
  }
}

/** Statically validates all registered class services without creating any instances. */
export function validateContainer(registry: DiServiceRegistry, scope?: Scope): IDiValidationResult {
  const issues: IDiValidationIssue[] = [];
  const nodes = collectGraphNodes(registry, scope);

  for (const node of nodes) {
    for (const dep of asDependable(node.implementation).__constructorDeps ?? []) {
      if (dep && SingleDiToken.isSingleToken(dep)) {
        validateSingleDependency({ node, dep, registry, scope, issues });
      }
    }
  }

  detectStaticCycles(nodes, issues);

  return {
    valid: issues.length === 0,
    issues,
  };
}
