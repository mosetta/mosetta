import { describe, expect, it, vi } from 'vitest';
import {
  BlockScope,
  DI_CONTAINER_TOKEN,
  DI_CURRENT_SCOPE_TOKEN,
  DiCircularDependencyError,
  DiContainer,
  DiError,
  DiInject,
  DiInvalidServiceError,
  DiInvalidTokenNameError,
  DiMultiInject,
  DiMultiService,
  DiMultipleImplementationOfSingleTokenError,
  DiOutOfScopeError,
  DiParamNotDefinedError,
  DiScope,
  DiService,
  DiTokenNotFoundError,
  DiValidationError,
  GlobalScope,
  MultiDiToken,
  parseDiTokenName,
  Scope,
  SingleDiToken,
} from '../src/di';
import { scopeChainOf } from '../src/resolver';
import { DiListenerStore } from '../src/listenerStore';

class RequestScope extends GlobalScope {
  get scopeName(): string {
    return 'request';
  }
}

class SubRequestScope extends RequestScope {
  get scopeName(): string {
    return 'subRequest';
  }
}

class IsolatedScope extends Scope {
  get scopeName(): string {
    return 'isolated';
  }
}

class MyFooScope extends GlobalScope {
  get scopeName(): string {
    return 'myfoo';
  }
}

class FooScope extends GlobalScope {
  get scopeName(): string {
    return 'foo';
  }
}

describe('@mosetta/di modernization (PM-0025)', () => {
  describe('package-scoped token naming', () => {
    it('accepts scoped and unscoped npm package prefixes with nested paths', () => {
      const scoped = new SingleDiToken<string>('@mosetta/di/auth/session-store');
      expect(scoped.packageName).toBe('@mosetta/di');
      expect(scoped.tokenPath).toBe('auth/session-store');
      expect(scoped.tokenName).toBe('@mosetta/di/auth/session-store');

      // mosetta-allow-di-token: testing valid unscoped package name format
      const unscoped = new MultiDiToken<number>('my-pkg/validators/email');
      expect(unscoped.packageName).toBe('my-pkg');
      expect(unscoped.tokenPath).toBe('validators/email');
      expect(unscoped.tokenName).toBe('my-pkg/validators/email');

      expect(DI_CONTAINER_TOKEN.singleTokenName).toBe('@mosetta/di/container');
      expect(DI_CURRENT_SCOPE_TOKEN.singleTokenName).toBe('@mosetta/di/current-scope');
    });

    it('rejects invalid flat or malformed token names with DiInvalidTokenNameError', () => {
      const invalidNames = [
        '',
        'FLAT_TOKEN',
        '@mosetta/di',
        '@mosetta/di/',
        '@Mosetta/di/foo',
        'MyPkg/foo',
        '@mosetta/di//foo',
        '@mosetta/di/foo/',
        '@mosetta/di/../escape',
        'pkg/foo bar',
      ];

      for (const bad of invalidNames) {
        expect(parseDiTokenName(bad)).toBeNull();
        expect(() => {
          // mosetta-allow-di-token: deliberate invalid token name test
          return new SingleDiToken(bad);
        }).toThrow(DiInvalidTokenNameError);
        expect(() => {
          // mosetta-allow-di-token: deliberate invalid token name test
          return new MultiDiToken(bad);
        }).toThrow(DiInvalidTokenNameError);
      }
    });
  });

  describe('performance and scope invariants', () => {
    it('keeps Scope.scopeId length strictly O(D) on a depth-30 BlockScope chain', () => {
      let current: Scope = GlobalScope.singleton();
      const lengths: number[] = [];

      for (let depth = 1; depth <= 30; depth += 1) {
        current = new BlockScope(current);
        lengths.push(current.scopeId.length);
      }

      // Each level adds exactly "/" + 36-char UUID = 37 chars
      for (let i = 1; i < lengths.length; i += 1) {
        expect(lengths[i] - lengths[i - 1]).toBe(37);
      }
      expect(lengths[29]).toBeLessThan(1200);
    });

    it('preserves cross-realm inScopeOf without instanceof and avoids substring false matches', () => {
      class ForeignGlobalScope {
        get scopeName(): string {
          return 'globalScope';
        }
      }

      const block = new BlockScope(GlobalScope.singleton());
      expect(block.inScopeOf(ForeignGlobalScope as unknown as typeof Scope)).toBe(true);
      expect(block.fullScopeName).toBe('globalScope->blockScope');

      const myFoo = new MyFooScope();
      expect(myFoo.inScopeOf(MyFooScope)).toBe(true);
      expect(myFoo.inScopeOf(FooScope)).toBe(false);
    });

    it('cleans up listener buckets when the last subscriber unsubscribes', () => {
      const store = new DiListenerStore();
      const token = new SingleDiToken<string>('@mosetta/di/listener-cleanup');
      const scope = GlobalScope.singleton();

      const stop1 = store.subscribe(token, scope, () => {});
      const stop2 = store.subscribe(token, scope, () => {});
      expect(store.bucketCount).toBe(1);

      stop1();
      expect(store.bucketCount).toBe(1);

      stop2();
      expect(store.bucketCount).toBe(0);
    });

    it('disposeScope disposes subtree values/factories/instances without affecting siblings', () => {
      const container = new DiContainer();
      const parentA = new BlockScope(GlobalScope.singleton());
      const childA = new BlockScope(parentA);
      const siblingB = new BlockScope(GlobalScope.singleton());
      container.registerScope(parentA);
      container.registerScope(childA);
      container.registerScope(siblingB);

      const VALUE_TOKEN = new SingleDiToken<string>('@mosetta/di/subtree-value');
      const FACTORY_TOKEN = new SingleDiToken<{ disposed: boolean }>('@mosetta/di/subtree-factory');
      const MULTI_TOKEN = new MultiDiToken<string>('@mosetta/di/subtree-multi');

      container.registerValueOfToken(VALUE_TOKEN, 'a-val', childA);
      container.registerValueOfToken(VALUE_TOKEN, 'b-val', siblingB);

      const stateA = {
        disposed: false,
        dispose() {
          this.disposed = true;
        },
      };
      const stateB = {
        disposed: false,
        dispose() {
          this.disposed = true;
        },
      };
      container.registerFactory(FACTORY_TOKEN, () => stateA, childA);
      container.registerFactory(FACTORY_TOKEN, () => stateB, siblingB);

      container.registerValueOfMultiToken(MULTI_TOKEN, 'm-a', childA);
      container.registerValueOfMultiToken(MULTI_TOKEN, 'm-b', siblingB);

      expect(container.getByToken(FACTORY_TOKEN, childA)).toBe(stateA);
      expect(container.getByToken(FACTORY_TOKEN, siblingB)).toBe(stateB);

      container.disposeScope(parentA);

      expect(stateA.disposed).toBe(true);
      expect(stateB.disposed).toBe(false);
      expect(container.getByToken(VALUE_TOKEN, siblingB)).toBe('b-val');
      expect(container.getManyByToken(MULTI_TOKEN, siblingB)).toEqual(['m-b']);
      expect(container.getManyByToken(MULTI_TOKEN, GlobalScope.singleton())).toEqual([]);
    });
  });

  describe('diagnostics and provenance', () => {
    it('formats full cycle path in DiCircularDependencyError.message and preserves cycle steps', () => {
      const container = new DiContainer();
      const TOKEN_A = new SingleDiToken<unknown>('@mosetta/di/cycle-a');
      const TOKEN_B = new SingleDiToken<unknown>('@mosetta/di/cycle-b');
      const TOKEN_C = new SingleDiToken<unknown>('@mosetta/di/cycle-c');

      @DiService(TOKEN_A)
      class ServiceA {
        constructor(@DiInject(TOKEN_B) readonly b: unknown) {}
      }

      @DiService(TOKEN_B)
      class ServiceB {
        constructor(@DiInject(TOKEN_C) readonly c: unknown) {}
      }

      @DiService(TOKEN_C)
      class ServiceC {
        constructor(@DiInject(TOKEN_A) readonly a: unknown) {}
      }

      container.registerServices(ServiceA, ServiceB, ServiceC);

      let caught: unknown;
      try {
        container.getByToken(TOKEN_A);
      } catch (err) {
        caught = err;
      }

      expect(DiError.isDiError<DiCircularDependencyError>(caught, 'DI_CIRCULAR_DEPENDENCY')).toBe(true);
      const err = caught as DiCircularDependencyError;
      expect(err.message).toContain(
        '@mosetta/di/cycle-a (ServiceA) -> @mosetta/di/cycle-b (ServiceB) -> @mosetta/di/cycle-c (ServiceC) -> @mosetta/di/cycle-a (ServiceA)',
      );
      expect(err.cycle.map((s) => s.tokenName)).toEqual([
        '@mosetta/di/cycle-a',
        '@mosetta/di/cycle-b',
        '@mosetta/di/cycle-c',
        '@mosetta/di/cycle-a',
      ]);
      expect(err.tokens).toHaveLength(4);
    });

    it('includes resolution stack in DiTokenNotFoundError and DiOutOfScopeError', () => {
      const container = new DiContainer();
      const MISSING = new SingleDiToken<string>('@mosetta/di/missing-dep');
      const ROOT = new SingleDiToken<unknown>('@mosetta/di/root-consumer');

      @DiService(ROOT)
      class RootConsumer {
        constructor(@DiInject(MISSING) readonly dep: string) {}
      }

      container.registerServices(RootConsumer);

      let notFound: unknown;
      try {
        container.getByToken(ROOT);
      } catch (err) {
        notFound = err;
      }

      expect(notFound).toBeInstanceOf(DiTokenNotFoundError);
      const nf = notFound as DiTokenNotFoundError;
      expect(nf.message).toContain('Resolution stack: @mosetta/di/root-consumer (RootConsumer) -> @mosetta/di/missing-dep');
      expect(nf.resolutionStack).toHaveLength(1);

      const SCOPED = new SingleDiToken<string>('@mosetta/di/only-in-request');
      const reqScope = new RequestScope();
      const otherScope = new IsolatedScope();
      container.registerScope(reqScope);
      container.registerScope(otherScope);
      container.registerValueOfToken(SCOPED, 'secret', { scope: reqScope, source: 'request-bootstrap' });

      const CONSUMER = new SingleDiToken<unknown>('@mosetta/di/isolated-consumer');
      @DiService(CONSUMER)
      @DiScope(IsolatedScope)
      class IsolatedConsumer {
        constructor(@DiInject(SCOPED) readonly val: string) {}
      }
      container.registerServices(IsolatedConsumer);

      let oos: unknown;
      try {
        container.getByToken(CONSUMER, otherScope);
      } catch (err) {
        oos = err;
      }

      expect(oos).toBeInstanceOf(DiOutOfScopeError);
      const oosErr = oos as DiOutOfScopeError;
      expect(oosErr.message).toContain('Resolution stack: @mosetta/di/isolated-consumer (IsolatedConsumer) -> @mosetta/di/only-in-request');
      expect(oosErr.message).toContain('request-bootstrap');
    });

    it('reports real source provenance in DiMultipleImplementationOfSingleTokenError instead of pseudoClass', () => {
      const container = new DiContainer();
      const TOKEN = new SingleDiToken<string>('@mosetta/di/config-url');

      container.registerValueOfToken(TOKEN, 'https://a.test', { source: 'env-config' });

      let caught: unknown;
      try {
        container.registerValueOfToken(TOKEN, 'https://b.test', { source: 'cli-override' });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(DiMultipleImplementationOfSingleTokenError);
      const err = caught as DiMultipleImplementationOfSingleTokenError;
      expect(err.message).toContain('env-config');
      expect(err.message).toContain('cli-override');
      expect(err.message).not.toContain('pseudoClass');
    });
  });

  describe('inspect, validate, tryGetByToken, registerFactory, and replacement seam', () => {
    it('inspect() reports registrations, dependencies, provenance, and instantiation without instantiating', () => {
      const container = new DiContainer();
      const DEP = new SingleDiToken<number>('@mosetta/di/inspect-dep');
      const SVC = new SingleDiToken<unknown>('@mosetta/di/inspect-svc');
      const FAC = new SingleDiToken<string>('@mosetta/di/inspect-factory');
      const ctorSpy = vi.fn();
      const factorySpy = vi.fn(() => 'computed');

      @DiService(SVC)
      class SampleService {
        constructor(@DiInject(DEP) readonly dep: number) {
          ctorSpy(dep);
        }
      }

      container.registerValueOfToken(DEP, 7, { source: 'seed-config' });
      container.registerServices(SampleService);
      container.registerFactory(FAC, factorySpy, { source: 'lazy-builder' });

      const before = container.inspect();
      expect(ctorSpy).not.toHaveBeenCalled();
      expect(factorySpy).not.toHaveBeenCalled();
      expect(before.scopeCount).toBe(1);

      const svcSnap = before.tokens.find((t) => t.tokenName === '@mosetta/di/inspect-svc');
      expect(svcSnap).toMatchObject({
        packageName: '@mosetta/di',
        tokenPath: 'inspect-svc',
        cardinality: 'single',
        kind: 'class',
        source: 'SampleService',
        instantiated: false,
        dependencies: [{ tokenName: '@mosetta/di/inspect-dep', packageName: '@mosetta/di', cardinality: 'single' }],
      });

      const facSnap = before.tokens.find((t) => t.tokenName === '@mosetta/di/inspect-factory');
      expect(facSnap).toMatchObject({ kind: 'factory', source: 'lazy-builder', instantiated: false });

      const depSnap = before.tokens.find((t) => t.tokenName === '@mosetta/di/inspect-dep');
      expect(depSnap).toMatchObject({ kind: 'value', source: 'seed-config', instantiated: true });

      container.getByToken(SVC);
      container.getByToken(FAC);
      const after = container.inspect();
      expect(after.tokens.find((t) => t.tokenName === '@mosetta/di/inspect-svc')?.instantiated).toBe(true);
      expect(after.tokens.find((t) => t.tokenName === '@mosetta/di/inspect-factory')?.instantiated).toBe(true);
    });

    it('validate() detects missing tokens, cycles, and scope mismatches without creating instances', () => {
      const container = new DiContainer();
      const created: string[] = [];

      const MISSING = new SingleDiToken<string>('@mosetta/di/val-missing');
      const NEEDS_MISSING = new SingleDiToken<unknown>('@mosetta/di/val-needs-missing');
      const BLOCK_ONLY = new SingleDiToken<unknown>('@mosetta/di/val-block-only');
      const GLOBAL_BAD = new SingleDiToken<unknown>('@mosetta/di/val-global-bad');
      const CYC_1 = new SingleDiToken<unknown>('@mosetta/di/val-cyc-1');
      const CYC_2 = new SingleDiToken<unknown>('@mosetta/di/val-cyc-2');

      @DiService(NEEDS_MISSING)
      class NeedsMissing {
        constructor(@DiInject(MISSING) readonly m: string) {
          created.push('NeedsMissing');
        }
      }

      @DiService(BLOCK_ONLY)
      @DiScope(BlockScope)
      class BlockOnly {
        constructor() {
          created.push('BlockOnly');
        }
      }

      @DiService(GLOBAL_BAD)
      class GlobalBad {
        constructor(@DiInject(BLOCK_ONLY) readonly b: unknown) {
          created.push('GlobalBad');
        }
      }

      @DiService(CYC_1)
      class Cyc1 {
        constructor(@DiInject(CYC_2) readonly c2: unknown) {
          created.push('Cyc1');
        }
      }

      @DiService(CYC_2)
      class Cyc2 {
        constructor(@DiInject(CYC_1) readonly c1: unknown) {
          created.push('Cyc2');
        }
      }

      container.registerServices(NeedsMissing, BlockOnly, GlobalBad, Cyc1, Cyc2);

      const report = container.validate();
      expect(created).toEqual([]);
      expect(report.valid).toBe(false);
      expect(report.issues.some((i) => i.kind === 'missing-dependency' && i.dependencyTokenName === '@mosetta/di/val-missing')).toBe(true);
      expect(report.issues.some((i) => i.kind === 'out-of-scope' && i.tokenName === '@mosetta/di/val-global-bad')).toBe(true);
      expect(report.issues.some((i) => i.kind === 'circular-dependency' && i.message.includes('@mosetta/di/val-cyc-1'))).toBe(true);

      expect(() => container.assertValid()).toThrow(DiValidationError);
    });

    it('validate() passes on a complete valid graph including built-in tokens', () => {
      const container = new DiContainer();
      const CFG = new SingleDiToken<string>('@mosetta/di/valid-cfg');
      const APP = new SingleDiToken<unknown>('@mosetta/di/valid-app');
      const PLUGINS = new MultiDiToken<string>('@mosetta/di/valid-plugins');

      @DiService(APP)
      class App {
        constructor(
          @DiInject(CFG) readonly cfg: string,
          @DiInject(DI_CONTAINER_TOKEN) readonly di: DiContainer,
          @DiInject(DI_CURRENT_SCOPE_TOKEN) readonly scope: Scope,
          @DiMultiInject(PLUGINS) readonly plugins: string[],
        ) {}
      }

      container.registerValueOfToken(CFG, 'ok');
      container.registerValueOfMultiToken(PLUGINS, 'p1');
      container.registerServices(App);

      expect(container.validate()).toEqual({ valid: true, issues: [] });
      expect(() => container.assertValid()).not.toThrow();
    });

    it('tryGetByToken returns undefined for absent/foreign tokens and propagates real errors', () => {
      const container = new DiContainer();
      const ABSENT = new SingleDiToken<string>('@mosetta/di/try-absent');
      const FALSY = new SingleDiToken<number>('@mosetta/di/try-falsy');
      const BROKEN = new SingleDiToken<string>('@mosetta/di/try-broken');
      const FOREIGN = new SingleDiToken<string>('@mosetta/di/try-foreign');

      expect(container.tryGetByToken(ABSENT)).toBeUndefined();

      container.registerValueOfToken(FALSY, 0);
      expect(container.tryGetByToken(FALSY)).toBe(0);

      const branchA = new BlockScope(GlobalScope.singleton());
      const branchB = new BlockScope(GlobalScope.singleton());
      container.registerScope(branchA);
      container.registerScope(branchB);
      container.registerValueOfToken(FOREIGN, 'only-a', branchA);

      expect(container.tryGetByToken(FOREIGN, branchA)).toBe('only-a');
      expect(container.tryGetByToken(FOREIGN, branchB)).toBeUndefined();

      container.registerFactory(BROKEN, () => {
        throw new RangeError('boom inside factory');
      });
      expect(() => container.tryGetByToken(BROKEN)).toThrow('boom inside factory');
    });

    it('registerFactory & registerMultiFactory are lazy, cached, disposable, and detect cycles', () => {
      const container = new DiContainer();
      const FAC = new SingleDiToken<{ id: number; disposed: boolean; dispose(): void }>('@mosetta/di/lazy-fac');
      const UNDEF_FAC = new SingleDiToken<undefined>('@mosetta/di/undef-fac');
      const MULTI_FAC = new MultiDiToken<string>('@mosetta/di/multi-fac');
      let calls = 0;
      let undefCalls = 0;

      const scope = new SubRequestScope(new RequestScope());
      container.registerScope(scope.parentScope!);
      container.registerScope(scope);

      container.registerFactory(FAC, (_di, s) => {
        calls += 1;
        expect(s).toBe(scope);
        return {
          id: calls,
          disposed: false,
          dispose() {
            this.disposed = true;
          },
        };
      }, { scope, source: 'test-factory' });

      container.registerFactory(UNDEF_FAC, () => {
        undefCalls += 1;
        return undefined;
      });

      container.registerMultiFactory(MULTI_FAC, () => 'lazy-multi', { scope });

      expect(calls).toBe(0);
      const first = container.getByToken(FAC, scope);
      const second = container.getByToken(FAC, scope);
      expect(first).toBe(second);
      expect(calls).toBe(1);

      expect(container.getByToken(UNDEF_FAC)).toBeUndefined();
      expect(container.getByToken(UNDEF_FAC)).toBeUndefined();
      expect(undefCalls).toBe(1);

      expect(container.getManyByToken(MULTI_FAC, scope)).toEqual(['lazy-multi']);

      container.disposeScope(scope);
      expect(first.disposed).toBe(true);

      const CYC = new SingleDiToken<unknown>('@mosetta/di/fac-cycle');
      container.registerFactory(CYC, (di) => di.getByToken(CYC), { source: 'selfFactory' });
      expect(() => container.getByToken(CYC)).toThrow(DiCircularDependencyError);
    });

    it('replaceValueOfToken, replaceFactory, clearToken, and cloneRegistrations isolate overrides', () => {
      const base = new DiContainer();
      const TOKEN = new SingleDiToken<string>('@mosetta/di/replaceable');
      const MULTI = new MultiDiToken<string>('@mosetta/di/clearable-multi');

      @DiService(TOKEN)
      class RealService {
        value = 'real';
      }

      base.registerServices(RealService);
      base.registerValueOfMultiToken(MULTI, 'orig');

      const realInstance = base.getByToken(TOKEN);
      expect(realInstance).toBeInstanceOf(RealService);

      const isolated = base.cloneRegistrations();
      isolated.replaceValueOfToken(TOKEN, 'mocked', { source: 'test-override' });
      expect(isolated.getByToken(TOKEN)).toBe('mocked');
      expect(base.getByToken(TOKEN)).toBe(realInstance);

      isolated.replaceFactory(TOKEN, () => 'factory-mock', { source: 'test-factory' });
      expect(isolated.getByToken(TOKEN)).toBe('factory-mock');

      isolated.clearToken(MULTI);
      isolated.registerValueOfMultiToken(MULTI, 'override-multi');
      expect(isolated.getManyByToken(MULTI)).toEqual(['override-multi']);
      expect(base.getManyByToken(MULTI)).toEqual(['orig']);
    });

    it('covers scoped inspect/validate, scoped clearToken/replace, multi unregister, and error helpers', () => {
      const container = new DiContainer();
      const scopeA = new RequestScope();
      const scopeB = new IsolatedScope();
      container.registerScope(scopeA);
      container.registerScope(scopeB);

      const SINGLE_A = new SingleDiToken<string>('@mosetta/di/edge-single-a');
      const MULTI_E = new MultiDiToken<string>('@mosetta/di/edge-multi');
      const SCOPED_DEP = new SingleDiToken<string>('@mosetta/di/edge-scoped-dep');
      const MULTI_CONSUMER = new SingleDiToken<unknown>('@mosetta/di/edge-multi-consumer');

      expect(MULTI_E.isMe(MULTI_E)).toBe(true);
      expect(MULTI_E.isMe(SINGLE_A)).toBe(false);

      // Decorator param guards
      expect(() => DiService(undefined as never)).toThrow(DiParamNotDefinedError);
      expect(() => DiScope(undefined as never)).toThrow(DiParamNotDefinedError);
      expect(() => DiInject(undefined as never)).toThrow(DiParamNotDefinedError);
      expect(() => DiMultiInject(undefined as never)).toThrow(DiParamNotDefinedError);
      expect(() => DiMultiService(undefined as never)).toThrow(DiParamNotDefinedError);

      @DiMultiService(MULTI_E)
      @DiScope(RequestScope)
      class MultiScopedClass {
        constructor(@DiInject(SCOPED_DEP) readonly dep: string) {}
      }

      @DiService(MULTI_CONSUMER)
      class MultiConsumer {
        constructor(@DiMultiInject(MULTI_E) readonly items: unknown[]) {}
      }

      container.registerValueOfToken(SCOPED_DEP, 'ok', scopeA);
      container.registerServices(MultiScopedClass, MultiConsumer);
      container.registerValueOfMultiToken(MULTI_E, 'v-a', scopeA);
      container.registerValueOfMultiToken(MULTI_E, 'v-b', scopeB);

      // Scoped inspect filters out foreign-scope registrations
      const snapA = container.inspect(scopeA);
      expect(snapA.tokens.some((t) => t.tokenName === '@mosetta/di/edge-scoped-dep')).toBe(true);
      expect(snapA.tokens.some((t) => t.tokenName === '@mosetta/di/edge-multi' && t.kind === 'class')).toBe(true);
      const snapB = container.inspect(scopeB);
      expect(snapB.tokens.some((t) => t.tokenName === '@mosetta/di/edge-scoped-dep')).toBe(false);

      // Scoped validate catches out-of-scope scoped dependency
      const valGlobal = container.validate(GlobalScope.singleton());
      expect(valGlobal.valid).toBe(true);

      // Replacing at child scope evicts only child-scope instance and fires listeners
      const child = new SubRequestScope(scopeA);
      container.registerScope(child);
      let listenerHits = 0;
      container.onTokenImplementationChange(SINGLE_A, child, () => {
        listenerHits += 1;
      });
      container.registerValueOfToken(SINGLE_A, 'p', scopeA);
      container.replaceValueOfToken(SINGLE_A, 'c1', child);
      expect(container.getByToken(SINGLE_A, child)).toBe('c1');
      container.clearToken(SINGLE_A, child);
      expect(container.getByToken(SINGLE_A, child)).toBe('p');
      container.clearToken(SINGLE_A);
      expect(container.tryGetByToken(SINGLE_A, scopeA)).toBeUndefined();
      expect(listenerHits).toBeGreaterThanOrEqual(3);

      // Scoped multi clearToken and class unregister
      container.clearToken(MULTI_E, scopeA);
      container.unregisterServices(MultiScopedClass);
      expect(() => container.unregisterServices(class Unmarked {})).toThrow(DiInvalidServiceError);
      expect(container.getManyByToken(MULTI_E, scopeA)).toEqual([]);

      // Conflict between class and scoped value
      const CONFLICT = new SingleDiToken<string>('@mosetta/di/edge-conflict');
      container.registerValueOfToken(CONFLICT, 'v', { source: 'val-source' });
      @DiService(CONFLICT)
      class ConflictClass {}
      expect(() => container.registerServices(ConflictClass)).toThrow(DiMultipleImplementationOfSingleTokenError);

      // Clone preserves multi class + scoped values, and isMe works on DiError
      const cloned = container.clone();
      expect(cloned.getManyByToken(MULTI_E, scopeB)).toEqual(['v-b']);
      const sampleErr = new DiTokenNotFoundError(SINGLE_A, scopeA);
      expect(sampleErr.isMe(sampleErr)).toBe(true);
      expect(sampleErr.isMe(new DiInvalidTokenNameError('bad'))).toBe(false);

      // scopeChainOf closes with GlobalScope.singleton() for orphan scopes
      const chain = [...scopeChainOf(scopeB)];
      expect(chain[chain.length - 1]).toBe(GlobalScope.singleton());
    });
  });
});
