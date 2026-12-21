/**
 * @doc Testing tiles and server actions
 *
 * `@mosetta/testing` provides lightweight, zero-server test helpers for Mosetta tiles and
 * `ServerAction` modules. Run tile UI tests with `renderTile` (controlled settings, children,
 * route params, preview mode, and mockable `useServerAction` handlers) and test server actions
 * with `createActionTestEnv` against a real in-memory SQLite database (`node:sqlite`), per-test
 * secrets, caller identity, and full Zod + `authorize()` execution.
 */

/**
 * @topic Testing React tiles
 *
 * `renderTile(tile, options)` mounts a `defineComponentSide` tile inside a real `BlueprintRoot`
 * and DI container without starting a browser or dev server. Pass `settings` (merged over
 * `defaultSettings()`), `children` tiles, `route` parameters, `previewMode`, and controlled
 * `actions` handlers (or a live `serverSide` module) to verify rendering, interactions, loading
 * states, and error states.
 */

/**
 * @topic Testing ServerActions with SQLite
 *
 * `createActionTestEnv(serverSide, options)` wires an isolated in-memory SQLite database
 * (`SqliteMemoryDatabase` over `@mosetta/sql/sqlite` on Node 22.18+) into `DATABASE_TOKEN`, along with
 * `SECRETS_TOKEN`, `CALLER_TOKEN`, and `BLOCK_TOKEN`. Every `env.invoke(token, input)` runs the
 * real schema validation (`400`), authorization (`401`/`403`), SQL migrations, transactions, and
 * queries so tests catch real SQL and access-control regressions.
 */

/**
 * @topic Testing DI graphs and overrides
 *
 * `createTestDi(options)` builds an isolated `DiContainer` (optionally cloned from a base
 * container via `from` without sharing mutable instances), registers scopes and services, applies
 * typed single/multi overrides (`overrideValue`, `overrideFactory`, `overrideMultiValues`,
 * `overrideMultiFactory`) stamped with `source: 'test-override'`, and disposes cleanly via
 * `dispose()`, `using`, or `useTestDiCleanup(afterEach)`. Use `assertDiGraphValid(container)` to
 * statically verify missing tokens, cycles, and scope mismatches without creating instances.
 * `renderTile` also accepts `diOverrides` to stub DI services consumed by `useDi` / `useDiOptional`.
 */

/**
 * @example Testing a tile and its SQLite-backed ServerAction with Vitest
 *
 * ```ts
 * import { describe, expect, it } from 'vitest';
 * import { createActionTestEnv, renderTile } from '@mosetta/testing';
 * import counterTile from '../tiles/counter/counter.component';
 * import counterServer from '../tiles/counter/counter.server';
 * import { bumpCountToken, readCountToken } from '../tiles/counter/counterCommon';
 *
 * describe('counter tile', () => {
 *   it('renders settings and invokes bump on click', async () => {
 *     const view = await renderTile(counterTile, {
 *       settings: { label: 'Visits', counterKey: 'home' },
 *       actions: {
 *         read: () => ({ key: 'home', count: 3 }),
 *         bump: () => ({ key: 'home', count: 4 }),
 *       },
 *     });
 *     try {
 *       expect(view.text()).toContain('Visits');
 *       expect(view.text()).toContain('3');
 *       await view.click('button');
 *       expect(view.text()).toContain('4');
 *     } finally {
 *       await view.unmount();
 *     }
 *   });
 *
 *   it('persists increments in in-memory SQLite', async () => {
 *     const env = await createActionTestEnv(counterServer);
 *     try {
 *       const bumped = await env.invoke(bumpCountToken, { key: 'home', step: 2 });
 *       expect(bumped.ok).toBe(true);
 *       expect(bumped.data).toEqual({ key: 'home', count: 2 });
 *
 *       const read = await env.invoke(readCountToken, { key: 'home' });
 *       expect(read.data).toEqual({ key: 'home', count: 2 });
 *     } finally {
 *       env.dispose();
 *     }
 *   });
 * });
 * ```
 */

export { TestingError } from './errors';
export type { TTestingErrorType } from './errors';

export { createMemoryDatabase, splitSqlScript, SqliteMemoryDatabase } from './sqliteMemory';

export { anonymousCaller, authenticatedCaller } from './caller';
export type {
  IAuthenticatedCallerOptions,
  ICallerPermissionInput,
} from './caller';

export {
  ActionTestEnv,
  createActionTestEnv,
  invokeAction,
} from './actionEnv';
export type {
  IActionInvocationResult,
  IActionTestEnvOptions,
  IInvokeActionOptions,
  IOneShotActionOptions,
} from './actionEnv';

export { DomTestHost } from './domHost';

export { MockServerActionExecutor } from './mockActionExecutor';
export type {
  IMockActionErrorResult,
  IRecordedActionCall,
  TMockActionHandler,
} from './mockActionExecutor';

export { renderTile } from './renderTile';
export type {
  IRenderedTile,
  IRenderTileOptions,
  ITestChildTile,
  IWaitForOptions,
} from './renderTile';

export {
  applyDiOverrides,
  assertDiGraphValid,
  createTestDi,
  disposeTrackedTestDis,
  overrideFactory,
  overrideMultiFactory,
  overrideMultiValues,
  overrideValue,
  useTestDiCleanup,
} from './diFixtures';
export type {
  IMultiFactoryOverride,
  IMultiValuesOverride,
  ISingleFactoryOverride,
  ISingleValueOverride,
  ITestDiHandle,
  ITestDiOptions,
  TAfterEachRegistrar,
  TDiOverride,
} from './diFixtures';
