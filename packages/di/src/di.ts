/**
 * @doc Scoped dependency injection
 *
 * Portable, zero-dependency DI container designed for multi-block UI trees, Node services, and
 * serverless isolates. Tokens use strict package-scoped names (`<packageName>/<tokenPath>`) via
 * `SingleDiToken<T>` (one winning implementation per scope chain) and `MultiDiToken<T>` (all
 * matching implementations collected across visible scopes).
 *
 * Supports both decorator-free lazy factories (`registerFactory`, `registerValueOfToken`) and
 * plain class metadata decorators (`@DiService`, `@DiMultiService`, `@DiScope`, `@DiInject`,
 * `@DiMultiInject`) without `reflect-metadata`, keeping bundle output deterministic across
 * esbuild, browsers, Node, Deno, Bun, and V8 isolates.
 *
 * Lookup walks the parent chain from the caller's `BlockScope` up to `GlobalScope`: the nearest
 * scope registration wins, while sibling `BlockScope` branches remain isolated. Consumers
 * subscribe reactively to registration changes via `onTokenImplementationChange(token, scope, cb)`,
 * resolve optional dependencies cleanly via `tryGetByToken()`, inspect registrations with
 * `inspect()`, and statically validate the dependency graph without instantiation via `validate()`.
 */
export * from './scope';
export * from './decorators';
export * from './tokens';
export * from './container';
export * from './constructable';
export * from './errors';
