import { AppError, Errors } from '@mosetta/core';
import { ErrorGate } from '@mosetta/core/internal';
import type { IAppErrorOptions, TAppErrorExposure } from '@mosetta/core';
import { IdentityError } from '@mosetta/identity';
import type { TIdentityErrorCode } from '@mosetta/identity';

/** Stable `AppError` type tags emitted by `@mosetta/auth-service`. */
export type TAuthServiceAppErrorType
  = | 'AUTH_CONFIG_ERROR'
    | 'AUTH_SESSION_ERROR'
    | 'AUTH_PROVIDER_ERROR'
    | 'AUTH_REQUEST_ERROR'
    | 'AUTH_UNAVAILABLE';

export interface IAuthServiceErrorOptions extends IAppErrorOptions {
  readonly appErrorType: TAuthServiceAppErrorType;
  readonly code: TIdentityErrorCode;
  readonly status: number;
}

export interface IAuthServiceErrorMetadata {
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
  readonly publicMessage?: string;
}

export interface IAuthSessionErrorOptions extends IAuthServiceErrorMetadata {
  readonly code?: 'INVALID_PASS' | 'IDENTITY_UNAVAILABLE';
  readonly status?: number;
  readonly exposure?: TAppErrorExposure;
}

export interface IAuthBoundaryFailure {
  readonly status: number;
  readonly code: TIdentityErrorCode;
  readonly message: string;
}

const DEFAULT_UNAVAILABLE_FAILURE: IAuthBoundaryFailure = (() => {
  const unavailable = new IdentityError('IDENTITY_UNAVAILABLE');
  return {
    status: unavailable.status,
    code: unavailable.code,
    message: unavailable.message,
  };
})();

/**
 * Base error for all domain failures in `@mosetta/auth-service`.
 * Extends `AppError` with a stable `appErrorType`, boundary metadata, and identity wire `code`.
 */
export abstract class AuthServiceError extends AppError {
  readonly code: TIdentityErrorCode;

  readonly status: number;

  protected constructor(options: IAuthServiceErrorOptions) {
    super(options);
    this.code = options.code;
    this.status = options.status;
  }
}

/** Raised when identity authority, OIDC, or consumer configuration is invalid. */
export class AuthConfigError extends AuthServiceError {
  constructor(message: string, options: IAuthServiceErrorMetadata = {}) {
    super({
      appErrorType: 'AUTH_CONFIG_ERROR',
      code: 'INVALID_CONFIG',
      message,
      status: 500,
      exposure: 'internal',
      publicMessage: options.publicMessage ?? new IdentityError('INVALID_CONFIG').message,
      retryable: false,
      details: options.details,
      parentError: options.parentError,
    });
  }
}

/** Raised when a browser session slot or login CAS transition fails. */
export class AuthSessionError extends AuthServiceError {
  constructor(message: string, options: IAuthSessionErrorOptions = {}) {
    const code = options.code ?? 'INVALID_PASS';
    const isUnavailable = code === 'IDENTITY_UNAVAILABLE';
    super({
      appErrorType: 'AUTH_SESSION_ERROR',
      code,
      message,
      status: options.status ?? (isUnavailable ? 503 : 401),
      exposure: options.exposure ?? (isUnavailable ? 'internal' : 'public'),
      publicMessage: options.publicMessage ?? new IdentityError(code).message,
      retryable: isUnavailable,
      details: options.details,
      parentError: options.parentError,
    });
  }

  static invalidPass(message: string, options: IAuthServiceErrorMetadata = {}): AuthSessionError {
    return new AuthSessionError(message, { ...options, code: 'INVALID_PASS', status: 401 });
  }

  static unavailable(message: string, options: IAuthServiceErrorMetadata = {}): AuthSessionError {
    return new AuthSessionError(message, { ...options, code: 'IDENTITY_UNAVAILABLE', status: 503 });
  }
}

/** Raised when an upstream OIDC or WorkOS identity provider fails or returns malformed data. */
export class AuthProviderError extends AuthServiceError {
  constructor(message: string, options: IAuthServiceErrorMetadata = {}) {
    super({
      appErrorType: 'AUTH_PROVIDER_ERROR',
      code: 'IDENTITY_UNAVAILABLE',
      message,
      status: 503,
      exposure: 'internal',
      publicMessage: options.publicMessage ?? DEFAULT_UNAVAILABLE_FAILURE.message,
      retryable: true,
      details: options.details,
      parentError: options.parentError,
    });
  }
}

/** Raised when an HTTP auth request payload or query string is invalid. */
export class AuthRequestError extends AuthServiceError {
  constructor(message: string, options: IAuthServiceErrorMetadata = {}) {
    super({
      appErrorType: 'AUTH_REQUEST_ERROR',
      code: 'INVALID_REQUEST',
      message,
      status: 400,
      exposure: 'public',
      publicMessage: options.publicMessage ?? new IdentityError('INVALID_REQUEST').message,
      retryable: false,
      details: options.details,
      parentError: options.parentError,
    });
  }
}

/** Single boundary translator preserving Mosetta identity wire statuses, codes, and no-store JSON responses. */
export class AuthErrorBoundary {
  static toFailure(error: unknown): IAuthBoundaryFailure {
    if (error instanceof IdentityError) {
      return { status: error.status, code: error.code, message: error.message };
    }
    if (error instanceof AuthServiceError) {
      const { payload } = ErrorGate.normalize(error, DEFAULT_UNAVAILABLE_FAILURE.message);
      return { status: payload.status, code: error.code, message: payload.message };
    }
    ErrorGate.normalize(Errors.toError(error), DEFAULT_UNAVAILABLE_FAILURE.message);
    return DEFAULT_UNAVAILABLE_FAILURE;
  }

  static toIdentityError(error: unknown, fallbackCode: TIdentityErrorCode = 'IDENTITY_UNAVAILABLE'): IdentityError {
    if (error instanceof IdentityError) {
      return error;
    }
    if (error instanceof AuthServiceError) {
      return new IdentityError(error.code);
    }
    return new IdentityError(fallbackCode);
  }

  static toJsonResponse(error: unknown, extraHeaders?: Readonly<Record<string, string>>): Response {
    const failure = AuthErrorBoundary.toFailure(error);
    return new Response(JSON.stringify({ error: { code: failure.code, message: failure.message } }), {
      status: failure.status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        ...extraHeaders,
      },
    });
  }

  static isCode(error: unknown, code: TIdentityErrorCode): boolean {
    if (error instanceof IdentityError || error instanceof AuthServiceError) {
      return error.code === code;
    }
    return false;
  }
}
