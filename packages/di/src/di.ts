/**
 * @doc Scoped dependency injection
 *
 * Portable, zero-dependency DI container designed for multi-block UI trees and serverless isolates.
 * Tokens are strongly typed via `SingleDiToken<T>` (one winning implementation per scope chain)
 * and `MultiDiToken<T>` (all matching implementations collected across the scope chain).
 *
 * Constructor injection uses plain class metadata (`@DiInject`, `@DiService`) without
 * `reflect-metadata`, keeping bundle output deterministic across esbuild, browsers, and V8
 * isolates.
 *
 * Lookup walks the parent chain from the caller's `BlockScope` up to `GlobalScope`: the nearest
 * scope registration wins, while sibling `BlockScope` branches remain isolated from each other.
 * Consumers subscribe reactively to registration changes via `onTokenImplementationChange(token,
 * scope, callback)`. Calling `clone()` creates a child-ready container that shares global
 * singletons while isolating multi-token and scoped entries.
 */
export * from './scope';
export * from './decorators';
export * from './tokens';
export * from './container';
export * from './constructable';
export * from './errors';
