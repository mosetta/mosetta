/**
 * @doc Application errors
 *
 * The base every error of the framework's packages derives from, and the way to recognize one
 * without `instanceof`. `AppError` is abstract: an error class declares itself with a TYPE TAG
 * (`appErrorType`, an upper-case name such as `PAGE_NOT_FOUND`), a `message`, boundary metadata
 * (`status`, `exposure`, `publicMessage`, `retryable`, `details`), and the `parentError` it wraps
 * when there is one. `AppError.isAppError<T>(error, type)` is the type guard: it reads the tag,
 * so it recognizes an error made by another copy of the class — two versions of a package on one
 * page, an error that crossed a boundary and kept its fields — where `instanceof` would say no.
 * `AppError.isAnyAppError(error)` matches any `AppError` across package copies. `error.isMe(other)`
 * asks whether another error is of the same kind.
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
 * `super({ appErrorType, message, status, exposure, publicMessage, retryable, details, parentError })`
 * and may add fields of its own (what was being looked for, where). `exposure` defaults to
 * `'internal'` so boundary gates never leak internal details to external callers unless the error
 * explicitly opts into `'public'` or supplies a safe `publicMessage`.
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
 *     super({
 *       appErrorType: 'PAGE_NOT_FOUND',
 *       message: `no page matches ${pattern}`,
 *       status: 404,
 *       exposure: 'public',
 *       parentError,
 *     });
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

export type TAppErrorExposure = 'public' | 'internal';

export interface IAppErrorOptions {
  readonly appErrorType: string;
  readonly message?: string;
  readonly parentError?: Error;
  readonly status?: number;
  readonly exposure?: TAppErrorExposure;
  readonly publicMessage?: string;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface IWithError {
  readonly error?: AppError;
}

export abstract class AppError extends Error {
  readonly appErrorType: string;

  readonly message: string;

  readonly parentError?: Error;

  readonly status?: number;

  readonly exposure: TAppErrorExposure;

  readonly publicMessage?: string;

  readonly retryable?: boolean;

  readonly details?: Readonly<Record<string, unknown>>;

  static isAnyAppError(error: unknown): error is AppError {
    return Boolean(
      error
      && typeof error === 'object'
      && 'appErrorType' in error
      && typeof (error as { readonly appErrorType?: unknown }).appErrorType === 'string'
      && (error as { readonly appErrorType: string }).appErrorType.length > 0,
    );
  }

  static isAppError<T extends AppError>(
    error: unknown,
    type: T['appErrorType'],
  ): error is T {
    if (AppError.isAnyAppError(error)) {
      return error.appErrorType === type;
    }

    return false;
  }

  protected constructor({
    appErrorType,
    message = 'app error',
    parentError,
    status,
    exposure = 'internal',
    publicMessage,
    retryable,
    details,
  }: IAppErrorOptions) {
    super(`[${appErrorType}] ${message}`);

    this.name = new.target.name;
    this.appErrorType = appErrorType;
    this.message = message;
    this.parentError = parentError;
    this.status = status;
    this.exposure = exposure;
    this.publicMessage = publicMessage;
    this.retryable = retryable;
    this.details = details;
  }

  isMe(error: unknown): error is this {
    return AppError.isAppError(error, this.appErrorType);
  }
}

/** Raised when an exhaustive discriminated-union check receives an unexpected variant at runtime. */
export class UnexpectedVariantError extends AppError {
  readonly value: unknown;

  constructor(value: unknown, context?: string) {
    const label = context ? `${context}: ` : '';
    super({
      appErrorType: 'UNEXPECTED_VARIANT',
      message: `${label}unexpected variant ${String(value)}`,
      status: 500,
      exposure: 'internal',
    });
    this.value = value;
  }
}

/** Raised when no blueprint page matches a requested route pattern. */
export class PageNotFoundError extends AppError {
  readonly pattern: string;

  constructor(pattern: string, parentError?: Error) {
    super({
      appErrorType: 'PAGE_NOT_FOUND',
      message: `No page matches "${pattern}"`,
      status: 404,
      exposure: 'public',
      parentError,
    });
    this.pattern = pattern;
  }
}
