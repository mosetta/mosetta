# @mosetta/di

Zero-dependency, TypeScript-first dependency injection container built for hierarchical UI trees, Node services, browsers, and serverless V8 isolates.

## Highlights

- **0 runtime dependencies** — pure ESM + `.d.ts` bundle with no `reflect-metadata` required.
- **Decorator-free or decorator-powered** — register lazy factories (`registerFactory`) and values (`registerValueOfToken`) without `experimentalDecorators`, or use `@DiService` / `@DiInject` when you prefer class decorators.
- **Package-scoped token naming (`<packageName>/<tokenPath>`)** — prevents silent cross-package collisions and makes ownership explicit in logs and diagnostics.
- **Hierarchical cross-realm scopes** — `GlobalScope`, `BlockScope`, and custom `Scope` subclasses resolve along the scope instance parent chain and match scope classes by cached `scopeName` chains (no `instanceof`), working safely across iframes, isolates, and duplicate bundles.
- **O(D) scope IDs & O(disposed) teardown** — `disposeScope()` tears down only the disposed subtree and calls `dispose()` on every `IDisposable` instance in it.
- **Reactive subscriptions** — `onTokenImplementationChange(token, scope, cb)` notifies consumers when a visible registration appears, changes, or is disposed.
- **Static graph inspection & validation** — `inspect()` and `validate()` / `assertValid()` catch missing dependencies, cycles, and scope violations **without instantiating any service**.
- **Rich error diagnostics** — full cycle chains (`A -> B -> C -> A`), resolution stacks on missing/out-of-scope errors, and registration `source` provenance.

## Installation

```bash
npm install @mosetta/di
# or
pnpm add @mosetta/di
```

Works out of the box in Node 22+, Deno, Bun, Vite, esbuild, and modern browsers.

## Quickstart (Decorator-Free)

No `reflect-metadata` and no `experimentalDecorators` required:

```ts
import {
  BlockScope,
  DiContainer,
  GlobalScope,
  MultiDiToken,
  SingleDiToken,
} from '@mosetta/di';

interface ILogger {
  info(message: string): void;
}

interface IUserRepo {
  findById(id: string): string;
}

const LOGGER_TOKEN = new SingleDiToken<ILogger>('@acme/app/logger');
const USER_REPO_TOKEN = new SingleDiToken<IUserRepo>('@acme/app/user-repo');
const PLUGINS_TOKEN = new MultiDiToken<string>('@acme/app/plugins');

const container = new DiContainer();

// Register a value with optional provenance source
container.registerValueOfToken(
  LOGGER_TOKEN,
  { info: (msg) => console.log(msg) },
  { source: 'app-bootstrap' },
);

// Register a lazy factory (instantiated once per scope, supports IDisposable)
container.registerFactory(
  USER_REPO_TOKEN,
  (di) => {
    const logger = di.getByToken(LOGGER_TOKEN);
    return {
      findById(id: string) {
        logger.info(`Lookup ${id}`);
        return `user:${id}`;
      },
    };
  },
  { source: 'user-repo-factory' },
);

container.registerValueOfMultiToken(PLUGINS_TOKEN, 'audit');
container.registerValueOfMultiToken(PLUGINS_TOKEN, 'metrics');

const repo = container.getByToken(USER_REPO_TOKEN);
repo.findById('42'); // "user:42"

// Optional lookup without try/catch
const missing = container.tryGetByToken(new SingleDiToken<string>('@acme/app/optional'));
// missing === undefined

// Scoped override in a BlockScope branch
const panelScope = new BlockScope(GlobalScope.singleton());
container.registerScope(panelScope);
container.registerValueOfToken(LOGGER_TOKEN, { info: () => {} }, panelScope);

// Tear down the branch (disposes only panelScope & its descendants)
container.disposeScope(panelScope);
```

## Class Decorators (Optional)

If you use TypeScript legacy decorators (`"experimentalDecorators": true`), `@mosetta/di` stores metadata directly on the constructor — still with **zero `reflect-metadata`**:

```ts
import {
  DiContainer,
  DiInject,
  DiMultiInject,
  DiMultiService,
  DiScope,
  DiService,
  GlobalScope,
  MultiDiToken,
  SingleDiToken,
} from '@mosetta/di';

const CONFIG_TOKEN = new SingleDiToken<{ apiUrl: string }>('@acme/sdk/config');
const VALIDATORS_TOKEN = new MultiDiToken<(value: string) => boolean>('@acme/sdk/validators');
const CLIENT_TOKEN = new SingleDiToken<ApiClient>('@acme/sdk/client');

@DiService(CLIENT_TOKEN)
@DiScope(GlobalScope)
class ApiClient {
  constructor(
    @DiInject(CONFIG_TOKEN) readonly config: { apiUrl: string },
    @DiMultiInject(VALIDATORS_TOKEN) readonly validators: Array<(value: string) => boolean>,
  ) {}
}

@DiMultiService(VALIDATORS_TOKEN)
class NonEmptyValidator {
  validate(value: string): boolean {
    return value.length > 0;
  }
}

const container = new DiContainer();
container.registerValueOfToken(CONFIG_TOKEN, { apiUrl: 'https://api.example.com' });
container.registerServices(ApiClient, NonEmptyValidator);

// Validate the graph statically before creating any instances
container.assertValid();

const client = container.getByToken(CLIENT_TOKEN);
```

## Token Naming Convention

Every `SingleDiToken` and `MultiDiToken` enforces `<packageName>/<tokenPath>` at construction time:

- Scoped npm package: `@scope/package/path` (for example, `@mosetta/di/container`, `@acme/auth/session-store`)
- Unscoped npm package: `package/path` (for example, `my-lib/http-client`)
- Invalid flat or malformed names throw `DiInvalidTokenNameError`.

Built-in tokens:

- `DI_CONTAINER_TOKEN` (`@mosetta/di/container`) — resolves to the active `DiContainer`.
- `DI_CURRENT_SCOPE_TOKEN` (`@mosetta/di/current-scope`) — resolves to the active `Scope`.

## Scopes & Reactivity

- `GlobalScope.singleton()` is registered by default on every container.
- `BlockScope` extends `GlobalScope` and chains instances (`new BlockScope(parentScope)`): a child scope sees registrations along its ancestor chain, shadows parent registrations with its own, and stays isolated from sibling branches.
- Custom scopes extend `GlobalScope` (or `Scope`) and define `get scopeName(): string`.
- `scope.inScopeOf(ScopeClass)` compares cached `scopeName` sets rather than `instanceof`, keeping resolution safe across realms and separate bundles.
- `container.onTokenImplementationChange(token, scope, callback)` returns an unsubscribe function and cleans up empty listener buckets automatically.

## Inspection, Static Validation & Overrides

- `container.inspect(scope?)` returns `{ scopeCount, tokens }` with each token's package, path, cardinality (`single` | `multi`), kind (`class` | `value` | `factory`), scope, provenance `source`, declared dependencies, and `instantiated` flag — without instantiating anything.
- `container.validate(scope?)` checks all registered class services for `missing-dependency`, `circular-dependency`, and `out-of-scope` issues without instantiating any service. `container.assertValid(scope?)` throws `DiValidationError` on failure.
- `container.replaceValueOfToken(token, value, scopeOrOptions?)`, `container.replaceFactory(token, factory, scopeOrOptions?)`, `container.clearToken(token, scope?)`, and `container.cloneRegistrations()` provide clean seams for scoped overrides and isolated test containers.

## Error Reference

All errors extend `DiError` with a cross-realm `appErrorType` tag (`DiError.isDiError(err, 'DI_*')`):

| Class | `appErrorType` | Meaning |
|---|---|---|
| `DiInvalidTokenNameError` | `DI_INVALID_TOKEN_NAME` | Token name does not match `<packageName>/<tokenPath>`. |
| `DiTokenNotFoundError` | `DI_TOKEN_NOT_FOUND` | Single token is not registered (includes resolution stack). |
| `DiOutOfScopeError` | `DI_OUT_OF_SCOPE` | Registration exists only outside the active scope chain (includes resolution stack & hint). |
| `DiCircularDependencyError` | `DI_CIRCULAR_DEPENDENCY` | Dependency cycle detected (message contains full `A -> B -> C -> A` chain). |
| `DiMultipleImplementationOfSingleTokenError` | `DI_DUPLICATED_TOKEN_IMPLEMENTATION` | Second registration for a `SingleDiToken` (shows existing & incoming `source`). |
| `DiMultiTokenImplementationAlreadyRegisteredError` | `DI_MULTI_TOKEN_IMPLEMENTATION_ALREADY_REGISTERED` | Same class registered twice for a `MultiDiToken`. |
| `DiScopeNotRegisteredError` | `DI_SCOPE_NOT_REGISTERED` | Resolution or value registration against an unregistered scope. |
| `DiInvalidServiceError` | `DI_INVALID_SERVICE` | Class passed to `registerServices` lacks `@DiService` / `@DiMultiService`. |
| `DiInvalidScopeError` | `DI_INVALID_SCOPE` | Scope subclass does not define its own `get scopeName()`. |
| `DiValidationError` | `DI_VALIDATION_FAILED` | Thrown by `assertValid()` when `validate()` reports issues. |

## Built for Mosetta

`@mosetta/di` powers the [Mosetta](https://mosetta.org) micro-frontend runtime and editor workbench, where independently built tiles share a single reactive DI graph across nested `BlockScope` trees and isolate boundaries. It is published as a standalone zero-dependency library under the MIT license.
