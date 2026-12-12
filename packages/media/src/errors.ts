import { AppError } from '@mosetta/core';
import { ErrorGate } from '@mosetta/core/internal';
import type { IAppErrorOptions, TAppErrorExposure } from '@mosetta/core';
import { IdentityError } from '@mosetta/identity';
import type { TIdentityErrorCode } from '@mosetta/identity';

/** Stable boundary error codes compatible with Mosetta media and identity contracts. */
export type TMediaErrorCode
  = | 'INVALID_CONFIG'
    | 'INVALID_REQUEST'
    | 'INVALID_PASS'
    | 'FORBIDDEN'
    | 'IDENTITY_UNAVAILABLE';

/** Stable `AppError` type tags emitted by `@mosetta/media`. */
export type TMediaAppErrorType
  = | 'MEDIA_CONFIG_ERROR'
    | 'MEDIA_REQUEST_ERROR'
    | 'MEDIA_AUTH_ERROR'
    | 'MEDIA_INTEGRITY_ERROR'
    | 'MEDIA_UNAVAILABLE';

export interface IMediaErrorOptions extends IAppErrorOptions {
  readonly appErrorType: TMediaAppErrorType;
  readonly code: TMediaErrorCode;
  readonly status: number;
}

export interface IMediaErrorMetadata {
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
  readonly publicMessage?: string;
}

export interface IMediaAuthErrorOptions extends IMediaErrorMetadata {
  readonly code?: 'INVALID_PASS' | 'FORBIDDEN';
  readonly status?: number;
}

export interface IMediaIntegrityErrorOptions extends IMediaErrorMetadata {
  readonly code?: 'FORBIDDEN' | 'IDENTITY_UNAVAILABLE';
  readonly status?: number;
  readonly exposure?: TAppErrorExposure;
}

export interface IMediaBoundaryFailure {
  readonly status: number;
  readonly code: TIdentityErrorCode;
  readonly message: string;
}

const VALID_BOUNDARY_CODES: ReadonlySet<string> = new Set<TMediaErrorCode>([
  'INVALID_CONFIG',
  'INVALID_REQUEST',
  'INVALID_PASS',
  'FORBIDDEN',
  'IDENTITY_UNAVAILABLE',
]);

const DEFAULT_UNAVAILABLE_FAILURE: IMediaBoundaryFailure = {
  status: 503,
  code: 'IDENTITY_UNAVAILABLE',
  message: 'The identity service is unavailable',
};

function extractBoundaryCode(error: AppError): TMediaErrorCode | null {
  if ('code' in error && typeof (error as { readonly code?: unknown }).code === 'string') {
    const candidate = (error as { readonly code: string }).code;
    if (VALID_BOUNDARY_CODES.has(candidate)) {
      return candidate as TMediaErrorCode;
    }
  }
  return null;
}

/**
 * Base error for all domain failures in `@mosetta/media`.
 * Extends `AppError` with a stable `appErrorType`, boundary metadata, and media error `code`.
 */
export abstract class MediaError extends AppError {
  readonly code: TMediaErrorCode;

  readonly status: number;

  protected constructor(options: IMediaErrorOptions) {
    super(options);
    this.code = options.code;
    this.status = options.status;
  }
}

/** Raised when media controller, storage binding, clock, or preview configuration is invalid. */
export class MediaConfigError extends MediaError {
  constructor(message: string, options: IMediaErrorMetadata = {}) {
    super({
      appErrorType: 'MEDIA_CONFIG_ERROR',
      code: 'INVALID_CONFIG',
      message,
      status: 500,
      exposure: 'internal',
      publicMessage: options.publicMessage ?? 'The media configuration is invalid',
      retryable: false,
      details: options.details,
      parentError: options.parentError,
    });
  }
}

/** Raised when caller-supplied media request parameters, JSON payloads, or byte ranges are invalid. */
export class MediaRequestError extends MediaError {
  constructor(message: string, options: IMediaErrorMetadata & { status?: 400 | 429 } = {}) {
    super({
      appErrorType: 'MEDIA_REQUEST_ERROR',
      code: 'INVALID_REQUEST',
      message,
      status: options.status ?? 400,
      exposure: 'public',
      publicMessage: options.publicMessage ?? 'The media request is invalid',
      retryable: false,
      details: options.details,
      parentError: options.parentError,
    });
  }
}

/** Raised when an access pass, upload ticket, preview lease, or permission check is denied. */
export class MediaAuthError extends MediaError {
  constructor(message: string, options: IMediaAuthErrorOptions = {}) {
    const code = options.code ?? 'FORBIDDEN';
    const isPass = code === 'INVALID_PASS';
    super({
      appErrorType: 'MEDIA_AUTH_ERROR',
      code,
      message,
      status: options.status ?? (isPass ? 401 : 403),
      exposure: 'public',
      publicMessage: options.publicMessage ?? (
        isPass
          ? 'The access pass is invalid or expired'
          : 'The requested media access is not allowed'
      ),
      retryable: false,
      details: options.details,
      parentError: options.parentError,
    });
  }

  static invalidPass(message: string, options: IMediaErrorMetadata = {}): MediaAuthError {
    return new MediaAuthError(message, { ...options, code: 'INVALID_PASS', status: 401 });
  }

  static forbidden(message: string, options: IMediaErrorMetadata = {}): MediaAuthError {
    return new MediaAuthError(message, { ...options, code: 'FORBIDDEN', status: 403 });
  }
}

/** Raised when staged/saved byte digests, sizes, types, or versions fail integrity verification. */
export class MediaIntegrityError extends MediaError {
  constructor(message: string, options: IMediaIntegrityErrorOptions = {}) {
    const code = options.code ?? 'FORBIDDEN';
    const isUnavailable = code === 'IDENTITY_UNAVAILABLE';
    super({
      appErrorType: 'MEDIA_INTEGRITY_ERROR',
      code,
      message,
      status: options.status ?? (isUnavailable ? 503 : 403),
      exposure: options.exposure ?? (isUnavailable ? 'internal' : 'public'),
      publicMessage: options.publicMessage ?? (
        isUnavailable
          ? 'Media integrity verification failed'
          : 'The requested media resource is not allowed'
      ),
      retryable: false,
      details: options.details,
      parentError: options.parentError,
    });
  }
}

/** Raised when media storage, hashing capabilities, catalogue state, or source policies are unavailable. */
export class MediaUnavailableError extends MediaError {
  constructor(message: string, options: IMediaErrorMetadata = {}) {
    super({
      appErrorType: 'MEDIA_UNAVAILABLE',
      code: 'IDENTITY_UNAVAILABLE',
      message,
      status: 503,
      exposure: 'internal',
      publicMessage: options.publicMessage ?? 'The media service is unavailable',
      retryable: true,
      details: options.details,
      parentError: options.parentError,
    });
  }
}

/** Normalizes domain and identity exceptions into safe, predictable media HTTP boundary payloads. */
export class MediaErrorMapper {
  static toBoundary(error: unknown): IMediaBoundaryFailure {
    if (error instanceof IdentityError) {
      return { status: error.status, code: error.code, message: error.message };
    }
    if (AppError.isAnyAppError(error)) {
      const boundaryCode = extractBoundaryCode(error);
      if (boundaryCode) {
        const { payload } = ErrorGate.normalize(error, DEFAULT_UNAVAILABLE_FAILURE.message);
        return { status: payload.status, code: boundaryCode, message: payload.message };
      }
    }
    return DEFAULT_UNAVAILABLE_FAILURE;
  }

  static isForbidden(error: unknown): boolean {
    if (error instanceof IdentityError) {
      return error.code === 'FORBIDDEN';
    }
    return error instanceof MediaError && error.code === 'FORBIDDEN';
  }
}
