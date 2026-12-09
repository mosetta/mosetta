import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '@mosetta/core';
import {
  BlockScope,
  DiContainer,
  DiInject,
  DiScope,
  DiService,
  GlobalScope,
  MultiDiToken,
  SingleDiToken,
} from '@mosetta/di';
import { defineComponentSide, useDi, useDiOptional } from '@mosetta/react';
import {
  assertDiGraphValid,
  createTestDi,
  overrideFactory,
  overrideMultiFactory,
  overrideMultiValues,
  overrideValue,
  renderTile,
  TestingError,
  useTestDiCleanup,
} from '../src/testing';

const GREETING_TOKEN = new SingleDiToken<string>('@mosetta/testing/greeting');
const OPTIONAL_BADGE_TOKEN = new SingleDiToken<string>('@mosetta/testing/optional-badge');
const RESOURCE_TOKEN = new SingleDiToken<{ readonly id: string; disposed: boolean; dispose(): void }>('@mosetta/testing/resource');
const PLUGINS_TOKEN = new MultiDiToken<string>('@mosetta/testing/plugins');

describe('@mosetta/testing DI fixtures (PM-0026)', () => {
  useTestDiCleanup(afterEach);

  it('creates an isolated container cloned from a base container with typed overrides stamped test-override', () => {
    const base = new DiContainer();
    const SERVICE_TOKEN = new SingleDiToken<GreeterService>('@mosetta/testing/greeter');

    @DiService(SERVICE_TOKEN)
    class GreeterService {
      constructor(@DiInject(GREETING_TOKEN) readonly greeting: string) {}

      say(name: string): string {
        return `${this.greeting}, ${name}!`;
      }
    }

    base.registerServices(GreeterService);
    base.registerValueOfToken(GREETING_TOKEN, 'Hello');
    base.registerValueOfMultiToken(PLUGINS_TOKEN, 'base-plugin');

    const baseGreeter = base.getByToken(SERVICE_TOKEN);
    expect(baseGreeter.say('World')).toBe('Hello, World!');

    const testDi = createTestDi({
      from: base,
      overrides: [
        overrideValue(GREETING_TOKEN, 'Howdy'),
        overrideMultiValues(PLUGINS_TOKEN, ['mock-a', 'mock-b']),
        overrideMultiFactory(PLUGINS_TOKEN, () => 'mock-factory'),
      ],
    });

    const testGreeter = testDi.get(SERVICE_TOKEN);
    expect(testGreeter).not.toBe(baseGreeter);
    expect(testGreeter.say('World')).toBe('Howdy, World!');
    expect(base.getByToken(GREETING_TOKEN)).toBe('Hello');
    expect(testDi.getMany(PLUGINS_TOKEN).sort()).toEqual(['mock-a', 'mock-b', 'mock-factory']);
    expect(base.getManyByToken(PLUGINS_TOKEN)).toEqual(['base-plugin']);

    const snap = testDi.inspect();
    expect(snap.tokens.find((t) => t.tokenName === '@mosetta/testing/greeting')?.source).toBe('test-override');
  });

  it('supports fluent overrides, BlockScope isolation, Symbol.dispose, and afterEach auto-cleanup', () => {
    const disposedIds: string[] = [];
    const factorySpy = vi.fn((_di, scope) => ({
      id: scope.scopeId,
      disposed: false,
      dispose() {
        this.disposed = true;
        disposedIds.push(this.id);
      },
    }));

    const testDi = createTestDi({
      overrides: [overrideFactory(RESOURCE_TOKEN, factorySpy)],
    });
    const blockA = testDi.createBlockScope();
    const blockB = testDi.createBlockScope();
    testDi.overrideValue(GREETING_TOKEN, 'Panel A', blockA);

    expect(testDi.tryGet(GREETING_TOKEN, blockA)).toBe('Panel A');
    expect(testDi.tryGet(GREETING_TOKEN, blockB)).toBeUndefined();

    const resource = testDi.get(RESOURCE_TOKEN);
    expect(factorySpy).toHaveBeenCalledTimes(1);
    expect(resource.disposed).toBe(false);

    testDi[Symbol.dispose]();
    expect(testDi.disposed).toBe(true);
    expect(resource.disposed).toBe(true);
    expect(disposedIds).toHaveLength(1);
    expect(() => testDi.get(RESOURCE_TOKEN)).toThrow(TestingError);
  });

  it('auto-disposes tracked handles via useTestDiCleanup without manual dispose()', () => {
    let cleanedUp = false;
    const handle = createTestDi();
    handle.overrideFactory(RESOURCE_TOKEN, () => ({
      id: 'auto',
      disposed: false,
      dispose() {
        cleanedUp = true;
      },
    }));
    handle.get(RESOURCE_TOKEN);
    expect(cleanedUp).toBe(false);

    // Manually verify the afterEach hook path as well
    let capturedHook: (() => void) | undefined;
    useTestDiCleanup((fn) => {
      capturedHook = fn;
    });
    capturedHook?.();
    expect(cleanedUp).toBe(true);
    expect(handle.disposed).toBe(true);
  });

  it('assertDiGraphValid passes on a valid graph without instantiating and fails with diagnostics + inspect dump on broken graphs', () => {
    const instantiated: string[] = [];
    const DEP = new SingleDiToken<string>('@mosetta/testing/valid-dep');
    const ROOT = new SingleDiToken<unknown>('@mosetta/testing/valid-root');

    @DiService(ROOT)
    class ValidRoot {
      constructor(@DiInject(DEP) readonly dep: string) {
        instantiated.push('ValidRoot');
      }
    }

    const validDi = createTestDi({
      services: [ValidRoot],
      overrides: [overrideValue(DEP, 'ready')],
    });
    expect(() => validDi.assertValid()).not.toThrow();
    expect(() => assertDiGraphValid(validDi.di)).not.toThrow();
    expect(instantiated).toEqual([]);

    // Broken graph: missing dep + cycle + out-of-scope
    const MISSING = new SingleDiToken<string>('@mosetta/testing/broken-missing');
    const NEEDS_MISSING = new SingleDiToken<unknown>('@mosetta/testing/broken-needs-missing');
    const CYC_A = new SingleDiToken<unknown>('@mosetta/testing/broken-cyc-a');
    const CYC_B = new SingleDiToken<unknown>('@mosetta/testing/broken-cyc-b');
    const BLOCK_SVC = new SingleDiToken<unknown>('@mosetta/testing/broken-block-svc');
    const GLOBAL_OOS = new SingleDiToken<unknown>('@mosetta/testing/broken-global-oos');

    @DiService(NEEDS_MISSING)
    class NeedsMissing {
      constructor(@DiInject(MISSING) readonly m: string) {
        instantiated.push('NeedsMissing');
      }
    }

    @DiService(CYC_A)
    class CycA {
      constructor(@DiInject(CYC_B) readonly b: unknown) {
        instantiated.push('CycA');
      }
    }

    @DiService(CYC_B)
    class CycB {
      constructor(@DiInject(CYC_A) readonly a: unknown) {
        instantiated.push('CycB');
      }
    }

    @DiService(BLOCK_SVC)
    @DiScope(BlockScope)
    class BlockSvc {
      constructor() {
        instantiated.push('BlockSvc');
      }
    }

    @DiService(GLOBAL_OOS)
    class GlobalOos {
      constructor(@DiInject(BLOCK_SVC) readonly b: unknown) {
        instantiated.push('GlobalOos');
      }
    }

    const brokenDi = createTestDi({
      services: [NeedsMissing, CycA, CycB, BlockSvc, GlobalOos],
    });

    let caught: unknown;
    try {
      assertDiGraphValid(brokenDi.di);
    } catch (err) {
      caught = err;
    }

    expect(instantiated).toEqual([]);
    expect(AppError.isAppError<TestingError>(caught, 'TESTING_DI_GRAPH_INVALID')).toBe(true);
    const message = (caught as TestingError).message;
    expect(message).toContain('[missing-dependency]');
    expect(message).toContain('@mosetta/testing/broken-missing');
    expect(message).toContain('[circular-dependency]');
    expect(message).toContain('@mosetta/testing/broken-cyc-a (CycA) -> @mosetta/testing/broken-cyc-b (CycB) -> @mosetta/testing/broken-cyc-a (CycA)');
    expect(message).toContain('[out-of-scope]');
    expect(message).toContain('Registered tokens:');
  });

  it('renderTile applies diOverrides for tiles consuming useDi and useDiOptional', async () => {
    const greetingTile = defineComponentSide({
      defaultSettings: () => ({}),
      Component() {
        const greeting = useDi(GREETING_TOKEN);
        const badge = useDiOptional(OPTIONAL_BADGE_TOKEN);
        return createElement('div', { 'data-test-id': 'di-tile' }, `${greeting}|${badge ?? 'none'}`);
      },
    });

    const view = await renderTile(greetingTile, {
      diOverrides: [
        overrideValue(GREETING_TOKEN, 'Welcome'),
        overrideFactory(OPTIONAL_BADGE_TOKEN, () => 'PRO'),
      ],
    });

    try {
      expect(view.query('[data-test-id="di-tile"]')?.textContent).toBe('Welcome|PRO');
      expect(view.di.inspect().tokens.find((t) => t.tokenName === '@mosetta/testing/greeting')?.source).toBe('test-override');
    } finally {
      await view.unmount();
    }

    const withoutOptional = await renderTile(greetingTile, {
      diOverrides: [overrideValue(GREETING_TOKEN, 'Hello')],
    });
    try {
      expect(withoutOptional.query('[data-test-id="di-tile"]')?.textContent).toBe('Hello|none');
    } finally {
      await withoutOptional.unmount();
    }

    // Verify GlobalScope default stays registered on new test containers
    const fresh = createTestDi({ scope: GlobalScope.singleton() });
    expect(fresh.scope).toBe(GlobalScope.singleton());
  });
});
