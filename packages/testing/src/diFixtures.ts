import { BlockScope, DiContainer, GlobalScope, Scope } from '@mosetta/di';
import type {
  IDiContainerSnapshot,
  MultiDiToken,
  SingleDiToken,
  TConstructable,
  TDiFactory,
} from '@mosetta/di';
import {
  applyDiOverrides,
  DEFAULT_TEST_OVERRIDE_SOURCE,
  overrideMultiValues,
} from './diOverrides';
import type { TDiOverride } from './diOverrides';
import { TestingError } from './errors';

export {
  applyDiOverrides,
  overrideFactory,
  overrideMultiFactory,
  overrideMultiValues,
  overrideValue,
} from './diOverrides';
export type {
  IMultiFactoryOverride,
  IMultiValuesOverride,
  ISingleFactoryOverride,
  ISingleValueOverride,
  TDiOverride,
} from './diOverrides';

export interface ITestDiOptions {
  /** Optional base container whose registrations and scopes are cloned into an isolated instance cache. */
  readonly from?: DiContainer;
  /** Additional class services to register in the test container. */
  readonly services?: readonly TConstructable[];
  /** Extra scopes to register upfront. */
  readonly scopes?: readonly Scope[];
  /** Default active scope for `get`/`tryGet`/`getMany`/`override*` calls (defaults to `GlobalScope.singleton()`). */
  readonly scope?: Scope;
  /** Declarative single/multi token overrides applied after cloning and registering services. */
  readonly overrides?: readonly TDiOverride[];
}

export interface ITestDiHandle {
  readonly di: DiContainer;
  readonly scope: Scope;
  readonly disposed: boolean;
  createBlockScope(parent?: Scope): BlockScope;
  registerServices(...services: readonly TConstructable[]): ITestDiHandle;
  overrideValue<T>(token: SingleDiToken<T>, value: T, scope?: Scope): ITestDiHandle;
  overrideFactory<T>(token: SingleDiToken<T>, factory: TDiFactory<T>, scope?: Scope): ITestDiHandle;
  overrideMultiValues<T>(token: MultiDiToken<T>, values: readonly T[], scope?: Scope): ITestDiHandle;
  overrideMultiFactory<T>(token: MultiDiToken<T>, factory: TDiFactory<T>, scope?: Scope): ITestDiHandle;
  get<T>(token: SingleDiToken<T>, scope?: Scope): T;
  tryGet<T>(token: SingleDiToken<T>, scope?: Scope): T | undefined;
  getMany<T>(token: MultiDiToken<T>, scope?: Scope): T[];
  inspect(scope?: Scope): IDiContainerSnapshot;
  assertValid(scope?: Scope): void;
  dispose(): void;
  [Symbol.dispose](): void;
}

export type TAfterEachRegistrar = (cleanup: () => void) => void;

const trackedHandles = new Set<ITestDiHandle>();

function formatSnapshotSummary(snapshot: IDiContainerSnapshot): string {
  if (snapshot.tokens.length === 0) {
    return '  (no tokens registered)';
  }

  return snapshot.tokens
    .map((t) => `  - ${t.tokenName} [${t.cardinality}/${t.kind}] scope=${t.scopeName} source=${t.source}`)
    .join('\n');
}

/**
 * Statically validates `container` without instantiating any services.
 * Throws a detailed `TestingError` (`TESTING_DI_GRAPH_INVALID`) listing every missing token,
 * circular dependency, or scope violation along with a compact `inspect()` snapshot.
 */
export function assertDiGraphValid(container: DiContainer, scope?: Scope): void {
  const result = container.validate(scope);

  if (result.valid) {
    return;
  }

  const issueLines = result.issues
    .map((issue, idx) => `  ${idx + 1}. [${issue.kind}] ${issue.message}`)
    .join('\n');
  const snapshotLines = formatSnapshotSummary(container.inspect(scope));

  throw new TestingError(
    'TESTING_DI_GRAPH_INVALID',
    `DI dependency graph validation failed (${result.issues.length} issue(s)):\n${issueLines}\n\nRegistered tokens:\n${snapshotLines}`,
    {
      details: {
        issueCount: result.issues.length,
        issues: result.issues,
      },
    },
  );
}

/** Disposes all active `createTestDi` handles created since the last cleanup. */
export function disposeTrackedTestDis(): void {
  for (const handle of [...trackedHandles]) {
    handle.dispose();
  }
}

/**
 * Registers automatic disposal of every `createTestDi` handle with Vitest's `afterEach`.
 * Call once inside a `describe` block: `useTestDiCleanup(afterEach)`.
 */
export function useTestDiCleanup(registerAfterEach: TAfterEachRegistrar): void {
  registerAfterEach(() => {
    disposeTrackedTestDis();
  });
}

class TestDiHandle implements ITestDiHandle {
  private isDisposed = false;

  constructor(
    readonly di: DiContainer,
    readonly scope: Scope,
  ) {}

  get disposed(): boolean {
    return this.isDisposed;
  }

  createBlockScope(parent: Scope = this.scope): BlockScope {
    this.ensureActive();
    const child = new BlockScope(parent);
    this.di.registerScope(child);

    return child;
  }

  registerServices(...services: readonly TConstructable[]): ITestDiHandle {
    this.ensureActive();
    this.di.registerServices(...services);

    return this;
  }

  overrideValue<T>(token: SingleDiToken<T>, value: T, scope: Scope = this.scope): ITestDiHandle {
    this.ensureActive();
    this.di.replaceValueOfToken(token, value, { scope, source: DEFAULT_TEST_OVERRIDE_SOURCE });

    return this;
  }

  overrideFactory<T>(token: SingleDiToken<T>, factory: TDiFactory<T>, scope: Scope = this.scope): ITestDiHandle {
    this.ensureActive();
    this.di.replaceFactory(token, factory, { scope, source: DEFAULT_TEST_OVERRIDE_SOURCE });

    return this;
  }

  overrideMultiValues<T>(token: MultiDiToken<T>, values: readonly T[], scope?: Scope): ITestDiHandle {
    this.ensureActive();
    applyDiOverrides(this.di, [overrideMultiValues(token, values, scope)], this.scope);

    return this;
  }

  overrideMultiFactory<T>(token: MultiDiToken<T>, factory: TDiFactory<T>, scope: Scope = this.scope): ITestDiHandle {
    this.ensureActive();
    this.di.registerMultiFactory(token, factory, { scope, source: DEFAULT_TEST_OVERRIDE_SOURCE });

    return this;
  }

  get<T>(token: SingleDiToken<T>, scope: Scope = this.scope): T {
    this.ensureActive();

    return this.di.getByToken(token, scope);
  }

  tryGet<T>(token: SingleDiToken<T>, scope: Scope = this.scope): T | undefined {
    this.ensureActive();

    return this.di.tryGetByToken(token, scope);
  }

  getMany<T>(token: MultiDiToken<T>, scope: Scope = this.scope): T[] {
    this.ensureActive();

    return this.di.getManyByToken(token, scope);
  }

  inspect(scope?: Scope): IDiContainerSnapshot {
    this.ensureActive();

    return this.di.inspect(scope);
  }

  assertValid(scope?: Scope): void {
    this.ensureActive();
    assertDiGraphValid(this.di, scope);
  }

  dispose(): void {
    if (this.isDisposed) {
      return;
    }

    this.isDisposed = true;
    trackedHandles.delete(this);
    this.di.dispose();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  private ensureActive(): void {
    if (this.isDisposed) {
      throw new TestingError('TESTING_DISPOSED', 'TestDiHandle has already been disposed.');
    }
  }
}

/**
 * Creates an isolated DI container handle for unit and component tests with typed overrides,
 * scoped lifecycle tracking, static graph validation, and idempotent `dispose()` / `Symbol.dispose`.
 */
export function createTestDi(options: ITestDiOptions = {}): ITestDiHandle {
  const di = options.from ? options.from.cloneRegistrations() : new DiContainer();
  const activeScope = options.scope ?? GlobalScope.singleton();

  if (activeScope !== GlobalScope.singleton()) {
    di.registerScope(activeScope);
  }

  for (const scope of options.scopes ?? []) {
    di.registerScope(scope);
  }

  if (options.services && options.services.length > 0) {
    di.registerServices(...options.services);
  }

  if (options.overrides && options.overrides.length > 0) {
    applyDiOverrides(di, options.overrides, activeScope);
  }

  const handle = new TestDiHandle(di, activeScope);
  trackedHandles.add(handle);

  return handle;
}
