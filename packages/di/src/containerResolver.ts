import type { TConstructable } from './constructable';
import type { DiContainer } from './container';
import { DiOutOfScopeError, DiTokenNotFoundError } from './errors';
import type { IDiResolutionStep } from './errors';
import type { DiInstanceStore } from './instanceStore';
import type { DiServiceRegistry } from './registry';
import { getConstructorOf } from './registryTypes';
import type { IClassRegistrationEntry, TScopedRegistrationEntry } from './registryTypes';
import { findHomeScope, homeScopeFor, isImplementationInScope, resolveConstructorDeps } from './resolver';
import { GlobalScope, Scope } from './scope';
import type { MultiDiToken, SingleDiToken, TAnyDiToken } from './tokens';

export function findScopedEntry(
  byScope: Map<string, TScopedRegistrationEntry>,
  scope: Scope,
): { readonly entry: TScopedRegistrationEntry; readonly link: Scope } | null {
  const globalRoot = GlobalScope.singleton();
  let sawGlobal = false;

  for (let link: Scope | undefined = scope; link; link = link.parentScope) {
    if (link === globalRoot || link.scopeId === globalRoot.scopeId) {
      sawGlobal = true;
    }

    const entry = byScope.get(link.scopeId);

    if (entry) {
      return { entry, link };
    }
  }

  if (!sawGlobal) {
    const globalEntry = byScope.get(globalRoot.scopeId);

    if (globalEntry) {
      return { entry: globalEntry, link: globalRoot };
    }
  }

  return null;
}

function getDeclaredScope(entry: IClassRegistrationEntry): TConstructable<Scope> {
  return (entry.implementation as unknown as { readonly __scope?: TConstructable<Scope> }).__scope ?? GlobalScope;
}

/** Resolves single, optional, and multi tokens against a container's registry and instance store. */
export class DiContainerResolver {
  constructor(
    private readonly container: DiContainer,
    private readonly registry: DiServiceRegistry,
    private readonly instances: DiInstanceStore,
  ) {}

  resolveSingleRequired(token: SingleDiToken<unknown>, scope: Scope): unknown {
    const byScope = this.registry.getScopedSingles(token.singleTokenName);

    if (byScope?.size) {
      const found = findScopedEntry(byScope, scope);

      if (found) {
        return this.resolveScopedEntry(token, found.entry, found.link);
      }

      if (!this.registry.hasSingleClass(token.singleTokenName)) {
        const [first] = byScope.values();

        throw new DiOutOfScopeError(scope, getConstructorOf(first.scope), {
          token,
          resolutionStack: this.instances.getResolutionStack(),
          hint: `Token is registered in scope ${first.scope.fullScopeName} (source: ${first.source}), which is not on the current scope chain.`,
        });
      }
    }

    const classEntry = this.registry.getSingleClass(token.singleTokenName);

    if (!classEntry) {
      throw new DiTokenNotFoundError(token, scope, {
        resolutionStack: this.instances.getResolutionStack(),
      });
    }

    const home = homeScopeFor({
      token,
      scope,
      implementation: classEntry.implementation,
      resolutionStack: this.instances.getResolutionStack(),
    });

    return this.instantiateClass(token, classEntry, home);
  }

  tryResolveSingle(token: SingleDiToken<unknown>, scope: Scope): unknown {
    const byScope = this.registry.getScopedSingles(token.singleTokenName);

    if (byScope?.size) {
      const found = findScopedEntry(byScope, scope);

      if (found) {
        return this.resolveScopedEntry(token, found.entry, found.link);
      }
    }

    const classEntry = this.registry.getSingleClass(token.singleTokenName);

    if (!classEntry) {
      return undefined;
    }

    const home = findHomeScope(scope, getDeclaredScope(classEntry));

    if (!home) {
      return undefined;
    }

    return this.instantiateClass(token, classEntry, home);
  }

  resolveMany(token: MultiDiToken<unknown>, scope: Scope): unknown[] {
    const entries = this.registry.getMultiEntries(token.multiTokenName);

    if (!entries || entries.size === 0) {
      return [];
    }

    const resolved: unknown[] = [];
    const globalId = GlobalScope.singleton().scopeId;

    for (const entry of entries) {
      if (entry.kind === 'class') {
        if (isImplementationInScope(scope, entry.implementation)) {
          resolved.push(this.instantiateClass(token, entry, scope));
        }

        continue;
      }

      if (entry.scope.scopeId === globalId || scope.isDescendantOf(entry.scope.scopeId)) {
        resolved.push(this.resolveScopedEntry(token, entry, entry.scope));
      }
    }

    return resolved;
  }

  private resolveScopedEntry(token: TAnyDiToken, entry: TScopedRegistrationEntry, scope: Scope): unknown {
    if (entry.kind === 'value') {
      return entry.value;
    }

    const tokenName = token.tokenName;

    if (this.instances.has(scope.scopeId, tokenName, entry)) {
      return this.instances.get(scope.scopeId, tokenName, entry);
    }

    const step: IDiResolutionStep = {
      token,
      tokenName,
      source: entry.source,
      scopeName: scope.fullScopeName,
    };

    const instance = this.instances.runTracked(
      { key: entry, step, scope },
      () => entry.factory(this.container, scope),
    );

    this.instances.set({ scopeId: scope.scopeId, tokenName, key: entry }, instance);

    return instance;
  }

  private instantiateClass(token: TAnyDiToken, entry: IClassRegistrationEntry, scope: Scope): unknown {
    const tokenName = token.tokenName;
    const { implementation } = entry;

    if (this.instances.has(scope.scopeId, tokenName, implementation)) {
      return this.instances.get(scope.scopeId, tokenName, implementation);
    }

    const step: IDiResolutionStep = {
      token,
      tokenName,
      source: entry.source,
      scopeName: scope.fullScopeName,
    };

    const instance = this.instances.runTracked(
      { key: implementation, step, scope, implementation },
      () => {
        const depsInstances = resolveConstructorDeps(this.container, implementation, scope);

        return new implementation(...depsInstances);
      },
    );

    this.instances.set({ scopeId: scope.scopeId, tokenName, key: implementation }, instance);

    return instance;
  }
}
