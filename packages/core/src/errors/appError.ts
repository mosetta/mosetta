/**
 * @doc Application errors
 *
 * The base every error of the framework's packages derives from, and the way to recognize one
 * without `instanceof`. `AppError` is abstract: an error class declares itself with a TYPE TAG
 * (`appErrorType`, an upper-case name such as `PAGE_NOT_FOUND`), a `message`, and the
 * `parentError` it wraps when there is one. `AppError.isAppError<T>(error, type)` is the type
 * guard: it reads the tag, so it recognizes an error made by another copy of the class — two
 * versions of a package on one page, an error that crossed a boundary and kept its fields — where
 * `instanceof` would say no. `error.isMe(other)` asks whether another error is of the same kind.
 *
 * `IWithError` is the shape of anything that may carry an error (`{ error?: AppError }`).
 * `Errors.toError(value)`, exported from the same package, turns whatever a `catch` caught into
 * an `Error`: an Error as it is, a string as the message, anything else as its JSON.
 */

/**
 * @topic The hierarchy
 *
 * `Error` → `AppError` → one class per thing that can go wrong, declared by the package it
 * belongs to, each with a tag of its own. The constructor is protected: a subclass calls
 * `super({ appErrorType, message, parentError })` and may add fields of its own (what was being
 * looked for, where). `message` is the words as given, `appErrorType` the tag, `parentError` the
 * cause — kept as a field, so a handler can look through a wrapped error to the one beneath.
 * Catch by tag, not by class, and a handler keeps working across package versions.
 */

/**
 * @example An error of your own
 *
 * ```ts
 * import { AppError } from '@mosetta/core';
 *
 * export class PageNotFoundError extends AppError {
 *   constructor(readonly pattern: string, parentError?: Error) {
 *     super({ appErrorType: 'PAGE_NOT_FOUND', message: `no page matches ${pattern}`, parentError });
 *   }
 * }
 *
 * try {
 *   throw new PageNotFoundError('/blog/{slug}');
 * } catch (error) {
 *   if (AppError.isAppError<PageNotFoundError>(error, 'PAGE_NOT_FOUND')) {
 *     error.pattern; // '/blog/{slug}' — narrowed to the class
 *   }
 * }
 * ```
 */

export interface IWithError {
  readonly error?: AppError;
}

export abstract class AppError extends Error {
  readonly appErrorType: string;

  readonly message: string;

  readonly parentError?: Error;

  static isAppError<T extends AppError>(
    error: unknown,
    type: T['appErrorType'],
  ): error is T {
    if (error && typeof error === 'object' && 'appErrorType' in error) {
      return error.appErrorType === type;
    }

    return false;
  }

  protected constructor({
    appErrorType,
    message = 'app error',
    parentError,
  }: {
    readonly appErrorType: string;
    readonly message?: string;
    readonly parentError?: Error;
  }) {
    super(`[${appErrorType}] ${message}`);

    this.appErrorType = appErrorType;
    this.message = message;
    this.parentError = parentError;
  }

  isMe(error: unknown): error is this {
    return AppError.isAppError(error, this.appErrorType);
  }
}
