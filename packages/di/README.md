# @distrojs/di

## 1.Introduction

`@distrojs/di` is a small but strict dependency injection container for TypeScript:

### 1.1. Key characteristics

* Class-based services  
* Strongly typed tokens  
* Hierarchical scopes  
* Single and multi services
* Explicit lifecycle and disposal  
* Container cloning for sandboxing

### 1.2. Main building blocks

* `SingleDiToken<T>` – identifies one implementation of a service type `T`  
* `MultiDiToken<T>` – identifies zero or more implementations of type `T`  
* `Scope` / `GlobalScope` – describe lifetime and visibility  
* `DiContainer` – central registry and resolver  
* `@DiService(TOKEN)` - marks class service as implementation of `TOKEN`
* `@DiMultiService(TOKEN)` - marks class service as one of implementation of `TOKEN`

## 2.Installation

2.1. Package installation

```bash
npm install @distrojs/di
# or
yarn add @distrojs/di
```

### 2.2. TypeScript configuration

Enable decorators

```json
{
  "compilerOptions": {
    "experimentalDecorators": true
  }
}
```

## 3.Core concepts

### 3.1. Tokens

* `SingleDiToken<T>` identifies a single implementation of type `T`.

```ts
import { SingleDiToken } from '@distrojs/di';

export const USER_SERVICE_TOKEN = new SingleDiToken<UserService>('USER_SERVICE');
```

*  `MultiDiToken<T>` identifies a collection (`T[]`) of implementations.

```ts
import { MultiDiToken } from '@distrojs/di';

export const USER_VALIDATORS_TOKEN = new MultiDiToken<UserValidator>('USER_VALIDATORS');
```

* Typing services via `tokenType`

  For better type inference you can use `typeof TOKEN.tokenType`:

```ts
const TOKEN = new SingleDiToken<{ value: number }>('VALUE_TOKEN');

@DiService(TOKEN)
class ValueService {
  value = 1;
}

class Consumer {
  constructor(
    @DiInject(TOKEN)
    private readonly service: typeof TOKEN.tokenType,
  ) {
    console.log(this.service.value);
  }
}
```

  For `MultiDiToken`:

```ts
const MULTI_TOKEN = new MultiDiToken<{ name: string }>('HANDLERS');

class Consumer {
constructor(
  @DiMultiInject(MULTI_TOKEN)
  private readonly handlers: typeof MULTI_TOKEN.tokenType,
) {
  console.log(this.handlers[0].name);
}
}
```

### 3.2. Scopes

* Base class `Scope`

  All scopes extend `GlobalScope`. It enforces an abstract getter `scopeName`:

```ts
import { GlobalScope } from '@distrojs/di';

abstract class RequestScope extends GlobalScope {
  get scopeName() {
    return 'request';
  }
}
```

* Requirement to implement `scopeName`

  Every concrete subclass in the chain must define `scopeName`.  
  Omitting it in a derived class will throw `DiInvalidScopeError` at runtime when constructing the scope instance.

* Scope hierarchy and `fullScopeName`

  `Scope` builds a full name based on prototype inheritance:

```ts
class AppScope extends GlobalScope {
  get scopeName() {
    return 'app';
  }
}

class RequestScope extends AppScope {
  get scopeName() {
    return 'request';
  }
}

const scope = new RequestScope(GlobalScope.singleton());
console.log(scope.fullScopeName); // "globalScope->app->request"
```

* Visibility: `inScopeOf`

  `scope.inScopeOf(SomeScopeClass)` checks whether the current scope is `SomeScopeClass` or a descendant (by prototype chain, not `instanceof`):

```ts
scope.inScopeOf(AppScope);       // true for RequestScope
scope.inScopeOf(RequestScope);   // true for RequestScope
scope.inScopeOf(GlobalScope);    // true, RequestScope extends AppScope extends GlobalScope
```

* GlobalScope

  `GlobalScope` is the root scope. `DiContainer` registers `GlobalScope.singleton()` automatically on construction.

### 3.3. DiContainer

* Responsibilities
    * Register scopes
    * Register class implementations and values
    * Resolve single and multi services
    * Manage lifetimes per scope
    * Detect circular dependencies
    * Dispose scopes and the whole container
    * Clone itself as a sandbox with shared instances

## 4. Decorators

### 4.1.`@DiService`

Marks a class as implementation of a `SingleDiToken<T>`.

Usage

```ts
const USER_SERVICE_TOKEN = new SingleDiToken<UserService>('USER_SERVICE');

@DiService(USER_SERVICE_TOKEN)
class UserService {
  // ...
}
```

Scope default

If no explicit `@DiScope` is applied, `@DiService` assigns `GlobalScope` as the service scope.

## 4.2. `@DiMultiService`

Marks a class as one of possibly many implementations of a `MultiDiToken<T>`.

Usage

```ts
const USER_VALIDATORS_TOKEN = new MultiDiToken<UserValidator>('USER_VALIDATORS');

@DiMultiService(USER_VALIDATORS_TOKEN)
class EmailValidator implements UserValidator {
  // ...
}

@DiMultiService(USER_VALIDATORS_TOKEN)
class PasswordValidator implements UserValidator {
  // ...
}
```

Scope default

If no explicit `@DiScope` is applied, `@DiMultiService` assigns `GlobalScope` as the scope.

### 4.3. Multiple tokens on one class

One class implementing multiple single tokens

You can combine several `@DiService` calls:

```ts
const TOKEN_A = new SingleDiToken<ServiceA>('TOKEN_A');
const TOKEN_B = new SingleDiToken<ServiceB>('TOKEN_B');

@DiService(TOKEN_A)
@DiService(TOKEN_B)
class SharedService implements ServiceA, ServiceB {
  // ...
}
```

One class implementing both single and multi tokens

```ts
const SINGLE = new SingleDiToken<Shared>('SINGLE_SHARED');
const MULTI = new MultiDiToken<Shared>('MULTI_SHARED');

@DiService(SINGLE)
@DiMultiService(MULTI)
class Shared {
  // ...
}
```

One class implementing multiple multi tokens

```ts
const HANDLERS_A = new MultiDiToken<Handler>('HANDLERS_A');
const HANDLERS_B = new MultiDiToken<Handler>('HANDLERS_B');

@DiMultiService(HANDLERS_A)
@DiMultiService(HANDLERS_B)
class LoggingHandler implements Handler {
  // ...
}
```

### 4.4. `@DiScope`

Overrides the scope type for a class marked by `@DiService` or `@DiMultiService`.

Usage

```ts
class RequestScope extends BaseTestScope {
  get scopeName() {
    return 'request';
  }
}

const TOKEN = new SingleDiToken<MyService>('MY_SERVICE');

@DiService(TOKEN)
@DiScope(RequestScope)
class MyService {
  // available only within RequestScope and its descendants
}
```

Scope visibility rules
  * A service scoped to `ParentScope`:
  * visible in instances of `ParentScope`
  * visible in instances whose `fullScopeName` starts with or contains `ParentScope` as a segment
  * not visible in unrelated scopes (throws `DiOutOfScopeError`)

### 4.5. `@DiInject`

Marks a constructor parameter for injection of a single service via `SingleDiToken`.

Usage

```ts
const REPO_TOKEN = new SingleDiToken<UserRepository>('USER_REPOSITORY');

@DiService(REPO_TOKEN)
class UserRepository {}

const SERVICE_TOKEN = new SingleDiToken<UserService>('USER_SERVICE');

@DiService(SERVICE_TOKEN)
class UserService {
constructor(
  @DiInject(REPO_TOKEN)
  private readonly repo: typeof REPO_TOKEN.tokenType,
) {}
}
```

### 4.6. `@DiMultiInject`

Marks a constructor parameter for injection of multiple implementations via `MultiDiToken`.

Usage

```ts
const VALIDATORS_TOKEN = new MultiDiToken<UserValidator>('USER_VALIDATORS');

@DiMultiService(VALIDATORS_TOKEN)
class EmailValidator implements UserValidator {}

@DiMultiService(VALIDATORS_TOKEN)
class PasswordValidator implements UserValidator {}

const SERVICE_TOKEN = new SingleDiToken<UserService>('USER_SERVICE');

@DiService(SERVICE_TOKEN)
class UserService {
constructor(
  @DiMultiInject(VALIDATORS_TOKEN)
  private readonly validators: typeof VALIDATORS_TOKEN.tokenType,
) {}
}
```

### 4.7. Special tokens

`DI_CONTAINER_TOKEN` - Injects the current `DiContainer` into a service:

```ts
@DiService(SERVICE_TOKEN)
class NeedsContainer {
constructor(
  @DiInject(DI_CONTAINER_TOKEN)
  private readonly di: typeof DI_CONTAINER_TOKEN.tokenType,
) {}
}
```

`DI_CURRENT_SCOPE_TOKEN` - Injects the scope instance from which the current resolution was requested:

```ts
@DiService(SERVICE_TOKEN)
@DiScope(BaseTestScope)
class NeedsScope {
constructor(
  @DiInject(DI_CURRENT_SCOPE_TOKEN)
  private readonly scope: typeof DI_CURRENT_SCOPE_TOKEN.tokenType,
) {}
}
```

## 5. Registering services and values

### 5.1. `DiContainer.registerServices(...services)`

Registers class implementations that were decorated with `@DiService` and/or `@DiMultiService`.

Usage

```ts
const container = new DiContainer();

container.registerServices(
    UserService,
    EmailValidator,
    PasswordValidator,
);
```

Error conditions
  * Class has no tokens set by decorators  
    Throws `DiInvalidServiceError`.
  * Another implementation already registered for the same `SingleDiToken`  
    Throws `DiMultipleImplementationOfSingleTokenError`.
  * Same implementation registered twice for the same `MultiDiToken`  
    Throws `DiMultiTokenImplementationAlreadyRegisteredError`.

### 5.2. `DiContainer.registerValueOfToken(token, value, scope?)`

Registers a fixed value as implementation of a `SingleDiToken<T>`.

```ts
const VALUE_TOKEN = new SingleDiToken<number>('VALUE_TOKEN');

container.registerValueOfToken(VALUE_TOKEN, 42);

const v = container.getByToken(VALUE_TOKEN); // 42
```

Scoping of values

```ts
const scope = new RequestScope(GlobalScope.singleton());
container.registerScope(scope);

container.registerValueOfToken(VALUE_TOKEN, 10, scope);
```

Therefore:
  * value is available in `RequestScope` and its descendants
  * resolving in unrelated scopes throws `DiOutOfScopeError`

### 5.3. `DiContainer.registerValueOfMultiToken(token, value, scope?)`

Registers a fixed value as one of the implementations of a `MultiDiToken<T>`.

```ts
const TAGS_TOKEN = new MultiDiToken<string>('TAGS');

container.registerValueOfMultiToken(TAGS_TOKEN, 'a');
container.registerValueOfMultiToken(TAGS_TOKEN, 'b');

const tags = container.getManyByToken(TAGS_TOKEN); // ['a', 'b']
```

Scope behavior

For single value:
  * each value is bound to a specific scope type via `@DiScope`
  * `getManyByToken` returns only values whose scope is visible from the current scope

### 5.4. `DiContainer.unregisterServices(...services)`

Detaches implementations from tokens. After this:
  * no new instances for these tokens can be resolved
  * already created instances remain alive and are not disposed here

Usage

```ts
container.unregisterServices(UserService, EmailValidator);
```

Error condition  
  * Class without tokens again leads to `DiInvalidServiceError`.

### 5.5. Scope registration

`DiContainer.registerScope(scope)`

Before using a custom `Scope` instance for resolution or value registration, you must register it:

```ts
const scope = new RequestScope(GlobalScope.singleton());
container.registerScope(scope);
```

Otherwise, `DiScopeNotRegisteredError` will be thrown.

## 6. Resolving services

### 6.1. `getByToken`

* Signature

```ts
class DiContainer {
  getByToken<T>(
    token: SingleDiToken<T>,
    scope: Scope = GlobalScope.singleton(),
  ): T {
  }
}
```

* Behavior
    * Validates that `scope` is registered
    * Special-cases `DI_CONTAINER_TOKEN` and `DI_CURRENT_SCOPE_TOKEN`
    * Looks up implementation by token name
    * Checks for circular dependency for this implementation
    * If an instance for `(scope, token, implementation)` exists, returns it
    * Validates that current scope is in scope of the requested scope (`inScopeOf`)
    * Resolves dependencies (recursively) and constructs a new instance
    * Caches the instance for this scope and token

* Error conditions
    * Scope is not registered `DiScopeNotRegisteredError`.
    * Token not registered `DiTokenNotFoundError`.
    * Service not visible from this scope `DiOutOfScopeError`.
    * Circular dependency `DiCircularDependencyError`.
    * Implementation is not marked with any scope (in practice only for invalid manual uses) `DiGetByTokenFatalError`.

### 6.2. `getManyByToken`

6.2.1. Signature

```ts
class DiContainer {
  getManyByToken<T>(
    token: MultiDiToken<T>,
    scope: Scope = GlobalScope.singleton(),
  ): T[] {
  }
}
```

Behavior

* Validates that `scope` is registered
* Iterates over all implementations registered for this `MultiDiToken`
* For each implementation:
    * validates its scope via `validateScope`
    * skips if out of scope
    * checks for circular dependency
    * returns cached instance or creates a new one and caches it

Result

* returns an array of instances visible from this scope
* if no implementations are available or visible, returns an empty array

Error condition

* Circular dependency throws `DiCircularDependencyError`.

### 6.3. Dependency resolution

* Constructor dependencies

  Dependencies are resolved based on metadata set by `@DiInject` and `@DiMultiInject`.

* Valid dependency types
    * `SingleDiToken`
    * `MultiDiToken`
    * `undefined` (no decorator used on parameter)

  Any other type leads to `DiUnknownTokenTypeError`.

### 6.4. Circular dependency detection

* Principle

  Circular detection works at implementation level (constructor), not at token level. It tracks which constructors are currently being instantiated:

    * starts instantiation of implementation A
    * if during dependency resolution A is requested again (directly or via a chain), `DiCircularDependencyError` is thrown

* Typical cases
    * Direct self-dependency

```ts
  const TOKEN = new SingleDiToken<unknown>('SELF');

  @DiService(TOKEN)
  class A {
    constructor(@DiInject(TOKEN) self: unknown) {}
  }
```

* Indirect dependency `A -> B -> A`
* Single and multi mixing, including when one class is bound to several tokens

## 7. Lifecycle and disposal

### 7.1. `IDisposable`

* Interface

```ts
  export interface IDisposable {
    dispose(): unknown;
  }
```

  If a resolved instance has a `dispose` method (checked structurally), it participates in disposal.

### 7.2. `disposeScope`

* Behavior

```ts
  container.disposeScope(scope);
```

* Unregisters the given scope and all scopes whose `scopeId` contains its id (descendants)
* Finds all instance ids in `serviceInstances` bound to these scopes
* Calls `dispose()` on those instances that implement it
* Removes them from the cache

### 7.3. `dispose` (container-level)

* Behavior

```ts
  container.dispose();
```

* Calls `dispose()` on all existing cached instances that support it
* Clears all internal maps and sets:
    * `serviceInstances`
    * `singleServiceImplementations`
    * `multiServiceImplementations`
    * `scopes`
    * `inProgress`
* After disposal, any resolution attempt will fail due to missing scopes or implementations

## 8. Cloning containers

### 8.1. `clone`

* Behavior

```ts
  const clone = container.clone();
```

* Registers a fresh internal `GlobalScope` for the new container (constructor behavior)
* Copies service instances map (shallow)
* Copies single service implementations map (shallow)
* Copies multi service implementations map, cloning each `Set<Constructable>` so they are independent between containers
* Copies all registered scope ids

* Consequences
    * Single and value instances are shared between original and clone (same object references)
    * Multi implementations sets are independent; registering or unregistering multi services in clone does not affect the original
    * `DI_CONTAINER_TOKEN` always injects the specific container instance (`clone` vs original), not shared

### 8.2. Use case: sandboxing

* Pattern

    * Use a base container as a registry of tokens and common instances
    * Clone it to create sandbox containers with the same services but independent multi registrations and scope lifecycle

## 9. Error types (overview)

### 9.1. `DiInvalidScopeError`

Scope class does not correctly implement `scopeName` (or a subclass forgets to reimplement it when required).

### 9.2. `DiScopeNotRegisteredError`

Resolution or value registration attempted with a `Scope` instance that was not previously registered via `registerScope`.

### 9.3. `DiTokenNotFoundError`

No implementation (value or service) registered for the given token.

### 9.4. `DiOutOfScopeError`

Requested token is implemented in a scope that is not visible from the current scope (`inScopeOf` returns false).

### 9.5. `DiInvalidServiceError`

Class passed to `registerServices` has no tokens attached via `@DiService` or `@DiMultiService`.

### 9.6. `DiMultipleImplementationOfSingleTokenError`

Second attempt to register a different implementation for the same `SingleDiToken`.

### 9.7. `DiMultiTokenImplementationAlreadyRegisteredError`

Same implementation class registered more than once for the same `MultiDiToken`.

### 9.8. `DiUnknownTokenTypeError`

Constructor dependency is neither `SingleDiToken` nor `MultiDiToken` nor `undefined`.

### 9.9. `DiCircularDependencyError`

Circular dependency detected while instantiating a service implementation.

### 9.10. `DiGetByTokenFatalError`

Fallback error for unexpected internal states (e.g. missing scope metadata where it should exist).

## 10. Possible extensions and patterns

### 10.1. Optional dependencies

* Pattern

    * Currently all dependencies are required; missing token leads to `DiTokenNotFoundError`
    * Optional semantics can be built on top:
        * Introduce nullable wrapper types
        * Custom `OptionalSingleDiToken` with separate resolution helper that swallows `DiTokenNotFoundError`

### 10.2. Async services

* Pattern

    * Library currently resolves dependencies synchronously
    * Async setup can be built using:
        * Initializer services that prepare async state and register values
        * Wrapper services that expose promises

### 10.3. Modules

* Pattern

    * Group services by feature modules:
        * Each module exposes a function that accepts `DiContainer` and registers all its tokens and scopes
        * Useful with cloning to create per-module sandboxes

### 10.4. Scope lifecycle hooks

* Pattern
    * On top of `disposeScope`, you can introduce custom initialization and teardown:
        * Register a special multi token like `SCOPE_INIT_HANDLERS`
        * Inject it where needed and call when scope is created or disposed
