import { Errors } from '@mosetta/core';
import { DiContainer, GlobalScope, Scope } from '@mosetta/di';
import type { MultiDiToken, SingleDiToken, TDiFactory } from '@mosetta/di';

export const DEFAULT_TEST_OVERRIDE_SOURCE = 'test-override';

export interface ISingleValueOverride {
  readonly kind: 'single-value';
  readonly token: SingleDiToken<unknown>;
  readonly value: unknown;
  readonly scope?: Scope;
  readonly source?: string;
}

export interface ISingleFactoryOverride {
  readonly kind: 'single-factory';
  readonly token: SingleDiToken<unknown>;
  readonly factory: TDiFactory<unknown>;
  readonly scope?: Scope;
  readonly source?: string;
}

export interface IMultiValuesOverride {
  readonly kind: 'multi-values';
  readonly token: MultiDiToken<unknown>;
  readonly values: readonly unknown[];
  readonly scope?: Scope;
  readonly source?: string;
}

export interface IMultiFactoryOverride {
  readonly kind: 'multi-factory';
  readonly token: MultiDiToken<unknown>;
  readonly factory: TDiFactory<unknown>;
  readonly scope?: Scope;
  readonly source?: string;
}

export type TDiOverride
  = | ISingleValueOverride
    | ISingleFactoryOverride
    | IMultiValuesOverride
    | IMultiFactoryOverride;

/** Creates a typed single-token value override for `createTestDi` or `renderTile`. */
export function overrideValue<T>(
  token: SingleDiToken<T>,
  value: T,
  scope?: Scope,
): ISingleValueOverride {
  return {
    kind: 'single-value',
    token,
    value,
    scope,
    source: DEFAULT_TEST_OVERRIDE_SOURCE,
  };
}

/** Creates a typed single-token lazy factory override for `createTestDi` or `renderTile`. */
export function overrideFactory<T>(
  token: SingleDiToken<T>,
  factory: TDiFactory<T>,
  scope?: Scope,
): ISingleFactoryOverride {
  return {
    kind: 'single-factory',
    token,
    factory,
    scope,
    source: DEFAULT_TEST_OVERRIDE_SOURCE,
  };
}

/** Creates a typed multi-token values replacement override for `createTestDi` or `renderTile`. */
export function overrideMultiValues<T>(
  token: MultiDiToken<T>,
  values: readonly T[],
  scope?: Scope,
): IMultiValuesOverride {
  return {
    kind: 'multi-values',
    token,
    values,
    scope,
    source: DEFAULT_TEST_OVERRIDE_SOURCE,
  };
}

/** Creates a typed multi-token lazy factory override for `createTestDi` or `renderTile`. */
export function overrideMultiFactory<T>(
  token: MultiDiToken<T>,
  factory: TDiFactory<T>,
  scope?: Scope,
): IMultiFactoryOverride {
  return {
    kind: 'multi-factory',
    token,
    factory,
    scope,
    source: DEFAULT_TEST_OVERRIDE_SOURCE,
  };
}

/** Applies declarative DI overrides to `container`, stamping `source: 'test-override'`. */
export function applyDiOverrides(
  container: DiContainer,
  overrides: readonly TDiOverride[],
  defaultScope: Scope = GlobalScope.singleton(),
): void {
  for (const item of overrides) {
    const scope = item.scope ?? defaultScope;
    const source = item.source ?? DEFAULT_TEST_OVERRIDE_SOURCE;

    switch (item.kind) {
      case 'single-value':
        container.replaceValueOfToken(item.token, item.value, { scope, source });
        break;
      case 'single-factory':
        container.replaceFactory(item.token, item.factory, { scope, source });
        break;
      case 'multi-values':
        container.clearToken(item.token, item.scope);
        for (const value of item.values) {
          container.registerValueOfMultiToken(item.token, value, { scope, source });
        }
        break;
      case 'multi-factory':
        container.registerMultiFactory(item.token, item.factory, { scope, source });
        break;
      default:
        Errors.assertNever(item);
    }
  }
}
