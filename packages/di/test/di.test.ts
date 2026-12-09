import { describe, expect, it } from 'vitest';
import {
  DI_CONTAINER_TOKEN,
  DI_CURRENT_SCOPE_TOKEN,
  DiCircularDependencyError,
  DiContainer,
  DiInject,
  DiInvalidScopeError,
  DiInvalidServiceError,
  DiMultiInject,
  DiMultiService,
  DiMultiTokenImplementationAlreadyRegisteredError,
  DiMultipleImplementationOfSingleTokenError,
  DiOutOfScopeError,
  DiScope,
  DiScopeNotRegisteredError,
  DiService,
  DiTokenNotFoundError,
  GlobalScope,
  MultiDiToken,
  Scope,
  SingleDiToken,
} from '../src/di';

class BaseTestScope extends GlobalScope {
  get scopeName() {
    return 'base';
  }
}

class ChildTestScope extends BaseTestScope {
  get scopeName() {
    return 'child';
  }
}

class OtherTestScope extends Scope {
  get scopeName() {
    return 'other';
  }
}

describe('@mosetta/di', () => {
  describe('Scope', () => {
    it('throws DiInvalidScopeError when subclass does not implement scopeName', () => {
      class PreBadScope extends Scope {
        protected get scopeName(): string {
          return 'PreBadScope';
        }
      }

      class BadScope extends PreBadScope {
        // forgot to implement scopeName in subclass
      }

      expect(() => {
        new BadScope();
      }).toThrow(DiInvalidScopeError);
    });

    it('builds fullScopeName for inheritance chain', () => {
      const scope = new ChildTestScope(new BaseTestScope());

      expect(scope.fullScopeName).toBe('globalScope->base->child');
    });

    it('inScopeOf returns true for parent and self, false for unrelated scope', () => {
      const parent = new BaseTestScope();
      const child = new ChildTestScope(parent);
      const other = new OtherTestScope();

      expect(child.inScopeOf(BaseTestScope)).toBe(true);
      expect(child.inScopeOf(ChildTestScope)).toBe(true);
      expect(child.inScopeOf(OtherTestScope)).toBe(false);

      expect(parent.inScopeOf(BaseTestScope)).toBe(true);
      expect(parent.inScopeOf(ChildTestScope)).toBe(false);

      expect(other.inScopeOf(BaseTestScope)).toBe(false);
    });

    it('GlobalScope.singleton returns the same instance', () => {
      const g1 = GlobalScope.singleton();
      const g2 = GlobalScope.singleton();

      expect(g1).toBe(g2);
      expect(g1.scopeName).toBe('globalScope');
    });
  });

  describe('DiContainer scopes', () => {
    it('knows about GlobalScope.singleton by default', () => {
      const container = new DiContainer();
      const globalScope = GlobalScope.singleton();

      const TOKEN = new SingleDiToken<unknown>('@mosetta/di/global-test-token');

      @DiService(TOKEN)
      class GlobalService {
        constructor() {}
      }

      container.registerServices(GlobalService);

      expect(() => container.getByToken(TOKEN, globalScope)).not.toThrow();
    });

    it('throws DiScopeNotRegisteredError for unregistered scope', () => {
      const container = new DiContainer();
      const unregisteredScope = new BaseTestScope();

      const TOKEN = new SingleDiToken<unknown>('@mosetta/di/unregistered-scope-token');

      expect(() => container.getByToken(TOKEN, unregisteredScope)).toThrow(
        DiScopeNotRegisteredError,
      );

      const multiToken = new MultiDiToken<unknown>('@mosetta/di/unregistered-scope-multi');

      expect(() => container.getManyByToken(multiToken, unregisteredScope)).toThrow(
        DiScopeNotRegisteredError,
      );
    });

    it('registerScope allows using a custom scope', () => {
      const container = new DiContainer();
      const customScope = new BaseTestScope();
      container.registerScope(customScope);

      const TOKEN = new SingleDiToken<{ value: number }>('@mosetta/di/custom-scope-token');

      @DiService(TOKEN)
      @DiScope(BaseTestScope)
      class ScopedService {
        value = 1;
      }

      container.registerServices(ScopedService);

      const instance = container.getByToken(TOKEN, customScope);
      expect(instance).toBeInstanceOf(ScopedService);
      expect(instance.value).toBe(1);
    });

    it('disposeScope removes scope and its descendants, and disposes instances in that scope', () => {
      const container = new DiContainer();
      const parentScope = new BaseTestScope();
      const childScope = new ChildTestScope(parentScope);

      container.registerScope(parentScope);
      container.registerScope(childScope);

      const TOKEN = new SingleDiToken<{ disposed: boolean }>('@mosetta/di/disposable-scoped-token');

      class DisposableService {
        disposed = false;

        dispose() {
          this.disposed = true;
        }
      }

      DiService(TOKEN)(DisposableService);
      DiScope(ChildTestScope)(DisposableService);

      container.registerServices(DisposableService);

      const childInstance = container.getByToken(TOKEN, childScope);

      container.disposeScope(parentScope);

      expect(childInstance.disposed).toBe(true);
      expect(() => container.getByToken(TOKEN, parentScope)).toThrow(
        DiScopeNotRegisteredError,
      );
      expect(() => container.getByToken(TOKEN, childScope)).toThrow(
        DiScopeNotRegisteredError,
      );
    });
  });

  describe('DiContainer service registration', () => {
    it('registers and resolves a single service via @DiService', () => {
      const container = new DiContainer();
      const TOKEN = new SingleDiToken<{ id: number }>('@mosetta/di/single-service-token');

      @DiService(TOKEN)
      class MyService {
        readonly id = Math.random();
      }

      container.registerServices(MyService);

      const instance = container.getByToken(TOKEN);
      expect(instance).toBeInstanceOf(MyService);
      expect(typeof instance.id).toBe('number');
    });

    it('registers and resolves multiple implementations via @DiMultiService', () => {
      const container = new DiContainer();
      const TOKEN = new MultiDiToken<{ name: string }>('@mosetta/di/multi-service-token');

      @DiMultiService(TOKEN)
      class Impl1 {
        name = 'impl1';
      }

      @DiMultiService(TOKEN)
      class Impl2 {
        name = 'impl2';
      }

      container.registerServices(Impl1, Impl2);

      const instances = container.getManyByToken(TOKEN);
      const names = instances.map((i) => i.name);

      expect(names.sort()).toEqual(['impl1', 'impl2']);
    });

    it('throws DiInvalidServiceError for class without tokens in registerServices', () => {
      const container = new DiContainer();

      class NoDecoratorsService {
        constructor() {}
      }

      expect(() => container.registerServices(NoDecoratorsService)).toThrow(
        DiInvalidServiceError,
      );
    });

    it('throws DiMultipleImplementationOfSingleTokenError for second implementation of the same SingleDiToken', () => {
      const container = new DiContainer();
      const TOKEN = new SingleDiToken<unknown>('@mosetta/di/duplicate-single-token');

      @DiService(TOKEN)
      class Service1 {}

      @DiService(TOKEN)
      class Service2 {}

      container.registerServices(Service1);

      expect(() => container.registerServices(Service2)).toThrow(
        DiMultipleImplementationOfSingleTokenError,
      );
    });

    it('throws DiMultiTokenImplementationAlreadyRegisteredError for duplicate multi implementation', () => {
      const container = new DiContainer();
      const TOKEN = new MultiDiToken<unknown>('@mosetta/di/duplicate-multi-token');

      @DiMultiService(TOKEN)
      class MultiImpl {}

      container.registerServices(MultiImpl);

      expect(() => container.registerServices(MultiImpl)).toThrow(
        DiMultiTokenImplementationAlreadyRegisteredError,
      );
    });

    it('unregisterServices detaches implementations so that new resolutions fail, but existing instances remain', () => {
      const container = new DiContainer();
      const TOKEN = new SingleDiToken<{ value: number }>('@mosetta/di/unregister-test-token');

      @DiService(TOKEN)
      class CounterService {
        value = 1;
      }

      container.registerServices(CounterService);

      const instance = container.getByToken(TOKEN);
      instance.value = 42;

      container.unregisterServices(CounterService);

      expect(() => container.getByToken(TOKEN)).toThrow(DiTokenNotFoundError);
      expect(instance.value).toBe(42);
    });
  });

  describe('DiContainer single service resolution', () => {
    it('a globally-declared service is ONE instance no matter which registered scope asks', () => {
      const container = new DiContainer();
      const TOKEN = new SingleDiToken<{ value: number }>('@mosetta/di/cached-single-token');

      @DiService(TOKEN)
      class MyService {
        value = Math.random();
      }

      container.registerServices(MyService);

      const s1 = container.getByToken(TOKEN);
      const s2 = container.getByToken(TOKEN);

      expect(s1).toBe(s2);

      // the instance lives at the level the implementation DECLARES (global by default) — asking
      // from a narrower scope walks up to the same home instead of multiplying the singleton
      const customScope = new BaseTestScope();
      container.registerScope(customScope);

      const s3 = container.getByToken(TOKEN, customScope);

      expect(s3).toBe(s1);
    });

    it('a scope-declared service homes its instance at the matching chain link', () => {
      const container = new DiContainer();
      const TOKEN = new SingleDiToken<{ value: number }>('@mosetta/di/homed-single-token');

      @DiService(TOKEN)
      @DiScope(BaseTestScope)
      class ScopedService {
        value = Math.random();
      }

      container.registerServices(ScopedService);

      const parentScope = new BaseTestScope();
      const childScope = new ChildTestScope(parentScope);
      container.registerScope(parentScope);
      container.registerScope(childScope);

      // the child's chain satisfies BaseTestScope at the PARENT link — one instance for the branch
      const fromChild = container.getByToken(TOKEN, childScope);
      const fromParent = container.getByToken(TOKEN, parentScope);

      expect(fromChild).toBe(fromParent);

      // a sibling branch is its own home
      const otherParent = new BaseTestScope();
      container.registerScope(otherParent);

      expect(container.getByToken(TOKEN, otherParent)).not.toBe(fromParent);
    });

    it('makes single service available in child scope when scoped to parent', () => {
      const container = new DiContainer();
      const parentScope = new BaseTestScope();
      const childScope = new ChildTestScope(parentScope);
      container.registerScope(parentScope);
      container.registerScope(childScope);

      const TOKEN = new SingleDiToken<unknown>('@mosetta/di/parent-scoped-token');

      @DiService(TOKEN)
      @DiScope(BaseTestScope)
      class ParentScopedService {}

      container.registerServices(ParentScopedService);

      const parentInstance = container.getByToken(TOKEN, parentScope);
      const childInstance = container.getByToken(TOKEN, childScope);

      expect(parentInstance).toBeInstanceOf(ParentScopedService);
      expect(childInstance).toBeInstanceOf(ParentScopedService);
    });

    it('throws DiOutOfScopeError when resolving in unrelated scope', () => {
      const container = new DiContainer();
      const scopeA = new BaseTestScope();
      const scopeB = new OtherTestScope();
      container.registerScope(scopeA);
      container.registerScope(scopeB);

      const TOKEN = new SingleDiToken<unknown>('@mosetta/di/out-of-scope-token');

      @DiService(TOKEN)
      @DiScope(BaseTestScope)
      class ScopedToA {}

      container.registerServices(ScopedToA);

      expect(() => container.getByToken(TOKEN, scopeB)).toThrow(DiOutOfScopeError);
    });

    it('throws DiTokenNotFoundError for unregistered single token', () => {
      const container = new DiContainer();
      const TOKEN = new SingleDiToken<unknown>('@mosetta/di/not-registered-single-token');

      expect(() => container.getByToken(TOKEN)).toThrow(DiTokenNotFoundError);
    });

    it('injects DI_CONTAINER_TOKEN into constructor parameter', () => {
      const container = new DiContainer();
      const TOKEN = new SingleDiToken<unknown>('@mosetta/di/container-inject-token');

      @DiService(TOKEN)
      class NeedsContainer {
        constructor(
          @DiInject(DI_CONTAINER_TOKEN) public readonly di: DiContainer,
        ) {}
      }

      container.registerServices(NeedsContainer);

      const instance = container.getByToken(TOKEN) as NeedsContainer;
      expect(instance.di).toBe(container);
    });

    it('injects DI_CURRENT_SCOPE_TOKEN into constructor parameter', () => {
      const container = new DiContainer();
      const TOKEN = new SingleDiToken<unknown>('@mosetta/di/scope-inject-token');
      const customScope = new BaseTestScope();
      container.registerScope(customScope);

      @DiService(TOKEN)
      @DiScope(BaseTestScope)
      class NeedsScope {
        constructor(
          @DiInject(DI_CURRENT_SCOPE_TOKEN) public readonly scope: Scope,
        ) {}
      }

      container.registerServices(NeedsScope);

      const instance = container.getByToken(TOKEN, customScope) as NeedsScope;
      expect(instance.scope).toBe(customScope);
    });

    it('detects circular dependency for direct self-dependency', () => {
      const container = new DiContainer();
      const TOKEN = new SingleDiToken<unknown>('@mosetta/di/direct-cycle-token');

      @DiService(TOKEN)
      class A {
        constructor(@DiInject(TOKEN) public readonly self: unknown) {}
      }

      container.registerServices(A);

      expect(() => container.getByToken(TOKEN)).toThrow(DiCircularDependencyError);
    });

    it('detects circular dependency for indirect cycle', () => {
      const container = new DiContainer();
      const TOKEN_A = new SingleDiToken<unknown>('@mosetta/di/indirect-a');
      const TOKEN_B = new SingleDiToken<unknown>('@mosetta/di/indirect-b');

      @DiService(TOKEN_A)
      class A {
        constructor(@DiInject(TOKEN_B) public readonly b: unknown) {}
      }

      @DiService(TOKEN_B)
      class B {
        constructor(@DiInject(TOKEN_A) public readonly a: unknown) {}
      }

      container.registerServices(A, B);

      expect(() => container.getByToken(TOKEN_A)).toThrow(DiCircularDependencyError);
    });
  });

  describe('DiContainer multi service resolution', () => {
    it('resolves all multi service implementations', () => {
      const container = new DiContainer();
      const TOKEN = new MultiDiToken<{ name: string }>('@mosetta/di/basic-multi-token');

      @DiMultiService(TOKEN)
      class Impl1 {
        name = 'impl1';
      }

      @DiMultiService(TOKEN)
      class Impl2 {
        name = 'impl2';
      }

      container.registerServices(Impl1, Impl2);

      const instances = container.getManyByToken(TOKEN);
      const names = instances.map((i) => i.name).sort();

      expect(names).toEqual(['impl1', 'impl2']);
    });

    it('caches multi service instances per scope', () => {
      const container = new DiContainer();
      const TOKEN = new MultiDiToken<{ id: number }>('@mosetta/di/cached-multi-token');

      @DiMultiService(TOKEN)
      class Impl {
        id = Math.random();
      }

      container.registerServices(Impl);

      const instances1 = container.getManyByToken(TOKEN);
      const instances2 = container.getManyByToken(TOKEN);

      expect(instances1[0]).toBe(instances2[0]);

      const customScope = new BaseTestScope();
      container.registerScope(customScope);

      const instances3 = container.getManyByToken(TOKEN, customScope);
      expect(instances3[0]).not.toBe(instances1[0]);
    });

    it('respects scope for multi services (parent vs child)', () => {
      const container = new DiContainer();
      const parentScope = new BaseTestScope();
      const childScope = new ChildTestScope(parentScope);
      container.registerScope(parentScope);
      container.registerScope(childScope);

      const TOKEN = new MultiDiToken<{ name: string }>('@mosetta/di/scoped-multi-token');

      @DiMultiService(TOKEN)
      @DiScope(BaseTestScope)
      class ParentImpl {
        name = 'parent';
      }

      @DiMultiService(TOKEN)
      @DiScope(ChildTestScope)
      class ChildImpl {
        name = 'child';
      }

      container.registerServices(ParentImpl, ChildImpl);

      const parentInstances = container.getManyByToken(TOKEN, parentScope);
      const parentNames = parentInstances.map((i) => i.name);
      expect(parentNames).toEqual(['parent']);

      const childInstances = container.getManyByToken(TOKEN, childScope);
      const childNames = childInstances.map((i) => i.name).sort();
      expect(childNames).toEqual(['child', 'parent']);
    });

    it('returns empty array when no multi implementations are available', () => {
      const container = new DiContainer();
      const TOKEN = new MultiDiToken<unknown>('@mosetta/di/empty-multi-token');

      const result = container.getManyByToken(TOKEN);
      expect(result).toEqual([]);
    });

    it('detects circular dependency involving multi dependency (single -> multi -> single)', () => {
      const container = new DiContainer();
      const CONSUMER_TOKEN = new SingleDiToken<unknown>('@mosetta/di/multi-consumer');
      const MULTI_TOKEN = new MultiDiToken<unknown>('@mosetta/di/cycle-multi');

      @DiService(CONSUMER_TOKEN)
      class Consumer {
        constructor(
          @DiMultiInject(MULTI_TOKEN) public readonly items: unknown[],
        ) {}
      }

      @DiMultiService(MULTI_TOKEN)
      class Provider {
        constructor(
          @DiInject(CONSUMER_TOKEN) public readonly consumer: Consumer,
        ) {}
      }

      container.registerServices(Consumer, Provider);

      expect(() => container.getByToken(CONSUMER_TOKEN)).toThrow(
        DiCircularDependencyError,
      );
    });
  });

  describe('DiContainer circular dependency variations', () => {
    it('detects circular dependency in long chain A -> B -> C -> A', () => {
      const container = new DiContainer();
      const TOKEN_A = new SingleDiToken<unknown>('@mosetta/di/long-a');
      const TOKEN_B = new SingleDiToken<unknown>('@mosetta/di/long-b');
      const TOKEN_C = new SingleDiToken<unknown>('@mosetta/di/long-c');

      @DiService(TOKEN_A)
      class A {
        constructor(@DiInject(TOKEN_B) public readonly b: unknown) {}
      }

      @DiService(TOKEN_B)
      class B {
        constructor(@DiInject(TOKEN_C) public readonly c: unknown) {}
      }

      @DiService(TOKEN_C)
      class C {
        constructor(@DiInject(TOKEN_A) public readonly a: unknown) {}
      }

      container.registerServices(A, B, C);

      expect(() => container.getByToken(TOKEN_A)).toThrow(
        DiCircularDependencyError,
      );
    });

    it('detects circular dependency through single and multi tokens sharing same implementation', () => {
      const container = new DiContainer();
      const TOKEN_1 = new SingleDiToken<unknown>('@mosetta/di/cycle-t1');
      const TOKEN_2 = new SingleDiToken<unknown>('@mosetta/di/cycle-t2');
      const MULTI = new MultiDiToken<unknown>('@mosetta/di/cycle-m');

      class SingleImpl {
        constructor(
          @DiMultiInject(MULTI) public readonly items: unknown[],
        ) {}
      }

      // one implementation for two single tokens
      DiService(TOKEN_1)(SingleImpl);
      DiService(TOKEN_2)(SingleImpl);

      class MultiImpl {
        constructor(
          @DiInject(TOKEN_2) public readonly dep: unknown,
        ) {}
      }

      DiMultiService(MULTI)(MultiImpl);

      container.registerServices(SingleImpl, MultiImpl);

      expect(() => container.getByToken(TOKEN_1)).toThrow(
        DiCircularDependencyError,
      );
    });

    it('detects circular dependency when implementation is both single and multi for the same class', () => {
      const container = new DiContainer();
      const SINGLE = new SingleDiToken<unknown>('@mosetta/di/self-single-multi');
      const MULTI = new MultiDiToken<unknown>('@mosetta/di/self-multi');

      class Impl {
        constructor(
          @DiMultiInject(MULTI) public readonly items: unknown[],
        ) {}
      }

      DiService(SINGLE)(Impl);
      DiMultiService(MULTI)(Impl);

      container.registerServices(Impl);

      expect(() => container.getByToken(SINGLE)).toThrow(
        DiCircularDependencyError,
      );
    });
  });

  describe('DiContainer value registration', () => {
    it('registerValueOfToken returns the registered value for single token', () => {
      const container = new DiContainer();
      const TOKEN = new SingleDiToken<number>('@mosetta/di/value-single-token');

      container.registerValueOfToken(TOKEN, 42);

      const value = container.getByToken(TOKEN);
      expect(value).toBe(42);
    });

    it('registerValueOfToken respects scope for single value', () => {
      const container = new DiContainer();
      const parentScope = new BaseTestScope();
      const childScope = new ChildTestScope(parentScope);
      container.registerScope(parentScope);
      container.registerScope(childScope);

      const TOKEN = new SingleDiToken<number>('@mosetta/di/scoped-value-single');

      container.registerValueOfToken(TOKEN, 10, parentScope);

      const parentValue = container.getByToken(TOKEN, parentScope);
      const childValue = container.getByToken(TOKEN, childScope);

      expect(parentValue).toBe(10);
      expect(childValue).toBe(10);

      const otherScope = new OtherTestScope();
      container.registerScope(otherScope);

      expect(() => container.getByToken(TOKEN, otherScope)).toThrow(
        DiOutOfScopeError,
      );
    });

    it('registerValueOfMultiToken returns all registered values', () => {
      const container = new DiContainer();
      const TOKEN = new MultiDiToken<string>('@mosetta/di/value-multi-token');

      container.registerValueOfMultiToken(TOKEN, 'a');
      container.registerValueOfMultiToken(TOKEN, 'b');

      const values = container.getManyByToken(TOKEN).sort();
      expect(values).toEqual(['a', 'b']);
    });

    it('registerValueOfMultiToken respects scope hierarchy', () => {
      const container = new DiContainer();
      const parentScope = new BaseTestScope();
      const childScope = new ChildTestScope(parentScope);
      container.registerScope(parentScope);
      container.registerScope(childScope);

      const TOKEN = new MultiDiToken<string>('@mosetta/di/scoped-value-multi');

      container.registerValueOfMultiToken(TOKEN, 'parent', parentScope);
      container.registerValueOfMultiToken(TOKEN, 'child', childScope);

      const parentValues = container.getManyByToken(TOKEN, parentScope);
      expect(parentValues).toEqual(['parent']);

      const childValues = container.getManyByToken(TOKEN, childScope).sort();
      expect(childValues).toEqual(['child', 'parent']);
    });

    it('registerValueOfToken and registerValueOfMultiToken throw DiScopeNotRegisteredError for unregistered scope', () => {
      const container = new DiContainer();
      const unregisteredScope = new BaseTestScope();

      const SINGLE = new SingleDiToken<number>('@mosetta/di/unregistered-scope-single-value');
      const MULTI = new MultiDiToken<number>('@mosetta/di/unregistered-scope-multi-value');

      expect(() => container.registerValueOfToken(SINGLE, 1, unregisteredScope),
      ).toThrow(DiScopeNotRegisteredError);

      expect(() => container.registerValueOfMultiToken(MULTI, 1, unregisteredScope),
      ).toThrow(DiScopeNotRegisteredError);
    });
  });

  describe('DiContainer scoped value registrations (the instance chain)', () => {
    it('a child scope resolves what its ancestors registered; a SIBLING does not', () => {
      const container = new DiContainer();
      const parentScope = new BaseTestScope();
      const childScope = new ChildTestScope(parentScope);
      const siblingScope = new ChildTestScope(new BaseTestScope());
      container.registerScope(parentScope);
      container.registerScope(childScope);
      container.registerScope(siblingScope.parentScope!);
      container.registerScope(siblingScope);

      const TOKEN = new SingleDiToken<string>('@mosetta/di/chain-value-token');
      container.registerValueOfToken(TOKEN, 'mine', parentScope);

      expect(container.getByToken(TOKEN, childScope)).toBe('mine');
      expect(container.hasByToken(TOKEN, childScope)).toBe(true);
      // the sibling's chain never passes the registering scope — same CLASS is not enough
      expect(container.hasByToken(TOKEN, siblingScope)).toBe(false);
      expect(() => container.getByToken(TOKEN, siblingScope)).toThrow(DiOutOfScopeError);
    });

    it('the nearest chain link wins: a child\'s own registration shadows the parent\'s', () => {
      const container = new DiContainer();
      const parentScope = new BaseTestScope();
      const childScope = new ChildTestScope(parentScope);
      container.registerScope(parentScope);
      container.registerScope(childScope);

      const TOKEN = new SingleDiToken<string>('@mosetta/di/shadowed-value-token');
      container.registerValueOfToken(TOKEN, 'outer', parentScope);
      container.registerValueOfToken(TOKEN, 'inner', childScope);

      expect(container.getByToken(TOKEN, childScope)).toBe('inner');
      expect(container.getByToken(TOKEN, parentScope)).toBe('outer');
    });

    it('a default (global) registration closes every chain — the pre-scoping behaviour', () => {
      const container = new DiContainer();
      const orphanScope = new BaseTestScope(); // constructed WITHOUT a parent link
      container.registerScope(orphanScope);

      const TOKEN = new SingleDiToken<number>('@mosetta/di/global-chain-token');
      container.registerValueOfToken(TOKEN, 7);

      expect(container.getByToken(TOKEN, orphanScope)).toBe(7);
      expect(container.hasByToken(TOKEN, orphanScope)).toBe(true);
    });

    it('disposeScope takes the scope\'s registrations along', () => {
      const container = new DiContainer();
      const scope = new BaseTestScope();
      container.registerScope(scope);

      const TOKEN = new SingleDiToken<string>('@mosetta/di/disposed-value-token');
      container.registerValueOfToken(TOKEN, 'temporary', scope);
      expect(container.hasByToken(TOKEN, scope)).toBe(true);

      container.disposeScope(scope);

      expect(container.hasByToken(TOKEN)).toBe(false);
    });
  });

  describe('DiContainer reactivity (onTokenImplementationChange)', () => {
    it('fires on a register along the listener\'s chain, and the unsubscribe stops it', () => {
      const container = new DiContainer();
      const parentScope = new BaseTestScope();
      const childScope = new ChildTestScope(parentScope);
      container.registerScope(parentScope);
      container.registerScope(childScope);

      const TOKEN = new SingleDiToken<string>('@mosetta/di/reactive-token');
      let fired = 0;
      const stop = container.onTokenImplementationChange(TOKEN, childScope, () => {
        fired += 1;
      });

      container.registerValueOfToken(TOKEN, 'arrived', parentScope);
      expect(fired).toBe(1);

      stop();
      container.disposeScope(parentScope);
      expect(fired).toBe(1);
    });

    it('does NOT fire for a registration on a foreign branch', () => {
      const container = new DiContainer();
      const listenerScope = new BaseTestScope();
      const foreignScope = new BaseTestScope();
      container.registerScope(listenerScope);
      container.registerScope(foreignScope);

      const TOKEN = new SingleDiToken<string>('@mosetta/di/foreign-reactive-token');
      let fired = 0;
      container.onTokenImplementationChange(TOKEN, listenerScope, () => {
        fired += 1;
      });

      container.registerValueOfToken(TOKEN, 'elsewhere', foreignScope);
      expect(fired).toBe(0);

      // …while the global root sits on every chain
      const GLOBAL_TOKEN = new SingleDiToken<string>('@mosetta/di/global-reactive-token');
      container.onTokenImplementationChange(GLOBAL_TOKEN, listenerScope, () => {
        fired += 1;
      });
      container.registerValueOfToken(GLOBAL_TOKEN, 'everywhere');
      expect(fired).toBe(1);
    });

    it('fires when a scope disposal takes the resolvable registration away', () => {
      const container = new DiContainer();
      const parentScope = new BaseTestScope();
      const childScope = new ChildTestScope(parentScope);
      container.registerScope(parentScope);
      container.registerScope(childScope);

      const TOKEN = new SingleDiToken<string>('@mosetta/di/disposal-reactive-token');
      container.registerValueOfToken(TOKEN, 'here', parentScope);

      let fired = 0;
      container.onTokenImplementationChange(TOKEN, childScope, () => {
        fired += 1;
      });

      container.disposeScope(parentScope);
      expect(fired).toBe(1);
      expect(container.hasByToken(TOKEN, childScope)).toBe(false);
    });
  });

  describe('DiContainer dispose and clone', () => {
    it('dispose calls dispose on all disposable instances and clears internal state', () => {
      const container = new DiContainer();
      const TOKEN = new SingleDiToken<{ disposed: boolean }>('@mosetta/di/dispose-all-token');

      class DisposableService {
        disposed = false;

        dispose() {
          this.disposed = true;
        }
      }

      DiService(TOKEN)(DisposableService);
      container.registerServices(DisposableService);

      const instance = container.getByToken(TOKEN);
      container.dispose();

      expect(instance.disposed).toBe(true);
      expect(() => container.getByToken(TOKEN)).toThrow(DiScopeNotRegisteredError);
    });

    it('clone shares instances but has independent multi implementations sets', () => {
      const container = new DiContainer();
      const SINGLE = new SingleDiToken<{ id: number }>('@mosetta/di/clone-single');
      const MULTI = new MultiDiToken<{ name: string }>('@mosetta/di/clone-multi');

      @DiService(SINGLE)
      class SingleService {
        id = Math.random();
      }

      @DiMultiService(MULTI)
      class MultiImpl1 {
        name = 'm1';
      }

      @DiMultiService(MULTI)
      class MultiImpl2 {
        name = 'm2';
      }

      container.registerServices(SingleService, MultiImpl1, MultiImpl2);

      const singleInstanceOriginal = container.getByToken(SINGLE);
      const multiInstancesOriginal = container.getManyByToken(MULTI);

      const clone = container.clone();

      const singleInstanceClone = clone.getByToken(SINGLE);
      const multiInstancesClone = clone.getManyByToken(MULTI);

      expect(singleInstanceClone).toBe(singleInstanceOriginal);
      expect(multiInstancesClone[0]).toBe(multiInstancesOriginal[0]);
      expect(multiInstancesClone[1]).toBe(multiInstancesOriginal[1]);

      @DiMultiService(MULTI)
      class MultiImpl3 {
        name = 'm3';
      }

      clone.registerServices(MultiImpl3);

      const cloneMultiNames = clone
        .getManyByToken(MULTI)
        .map((i) => i.name)
        .sort();
      const originalMultiNames = container
        .getManyByToken(MULTI)
        .map((i) => i.name)
        .sort();

      expect(cloneMultiNames).toEqual(['m1', 'm2', 'm3']);
      expect(originalMultiNames).toEqual(['m1', 'm2']);
    });
  });
});
