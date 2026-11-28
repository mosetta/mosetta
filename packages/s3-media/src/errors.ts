import { AppError } from '@mosetta/core';
import type { IAppErrorOptions, TAppErrorExposure } from '@mosetta/core';

/** Stable boundary error codes compatible with Mosetta media/identity boundaries. */
export type TS3MediaErrorCode
  = | 'INVALID_CONFIG'
    | 'INVALID_REQUEST'
    | 'INVALID_PASS'
    | 'FORBIDDEN'
    | 'IDENTITY_UNAVAILABLE';

/** Stable `AppError` type tags emitted by `@mosetta/s3-media`. */
export type TS3MediaAppErrorType
  = | 'S3_MEDIA_CONFIG_ERROR'
    | 'S3_MEDIA_REQUEST_ERROR'
    | 'S3_MEDIA_TICKET_EXPIRED'
    | 'S3_MEDIA_INTEGRITY_ERROR'
    | 'S3_MEDIA_UPSTREAM_ERROR';

export interface IS3MediaErrorOptions extends IAppErrorOptions {
  readonly appErrorType: TS3MediaAppErrorType;
  readonly code: TS3MediaErrorCode;
}

export interface IS3MediaErrorMetadata {
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
  readonly publicMessage?: string;
}

export interface IS3MediaIntegrityErrorOptions extends IS3MediaErrorMetadata {
  readonly code?: 'FORBIDDEN' | 'IDENTITY_UNAVAILABLE';
  readonly status?: number;
  readonly exposure?: TAppErrorExposure;
}

export interface IS3MediaUpstreamErrorOptions extends IS3MediaErrorMetadata {
  readonly code?: 'IDENTITY_UNAVAILABLE' | 'FORBIDDEN';
  readonly status?: number;
  readonly upstreamStatus?: number;
  readonly exposure?: TAppErrorExposure;
  readonly retryable?: boolean;
}

/**
 * Base error for all domain failures in `@mosetta/s3-media`.
 * Extends `AppError` with a stable `appErrorType`, boundary metadata, and media error `code`.
 */
export abstract class S3MediaError extends AppError {
  readonly code: TS3MediaErrorCode;

  protected constructor(options: IS3MediaErrorOptions) {
    super(options);
    this.code = options.code;
  }
}

/** Raised when S3 endpoints, credentials, buckets, prefixes, profiles, or bindings are invalid. */
export class S3MediaConfigError extends S3MediaError {
  constructor(message: string, options: IS3MediaErrorMetadata = {}) {
    super({
      appErrorType: 'S3_MEDIA_CONFIG_ERROR',
      code: 'INVALID_CONFIG',
      message,
      status: 500,
      exposure: 'internal',
      publicMessage: options.publicMessage ?? 'The media storage configuration is invalid',
      retryable: false,
      details: options.details,
      parentError: options.parentError,
    });
  }
}

/** Raised when caller-supplied request parameters (Range header, presign TTL, URL, byte limit) are invalid. */
export class S3MediaRequestError extends S3MediaError {
  constructor(message: string, options: IS3MediaErrorMetadata = {}) {
    super({
      appErrorType: 'S3_MEDIA_REQUEST_ERROR',
      code: 'INVALID_REQUEST',
      message,
      status: 400,
      exposure: 'public',
      publicMessage: options.publicMessage,
      retryable: false,
      details: options.details,
      parentError: options.parentError,
    });
  }
}

/** Raised when a media upload ticket has expired before presigned upload issuance completes. */
export class S3MediaTicketError extends S3MediaError {
  constructor(message: string, options: IS3MediaErrorMetadata = {}) {
    super({
      appErrorType: 'S3_MEDIA_TICKET_EXPIRED',
      code: 'INVALID_PASS',
      message,
      status: 401,
      exposure: 'public',
      publicMessage: options.publicMessage ?? 'The media upload ticket is expired',
      retryable: false,
      details: options.details,
      parentError: options.parentError,
    });
  }
}

/** Raised when stored object bytes, metadata, checksums, ownership, or binding fingerprints fail verification. */
export class S3MediaIntegrityError extends S3MediaError {
  constructor(message: string, options: IS3MediaIntegrityErrorOptions = {}) {
    const code = options.code ?? 'FORBIDDEN';
    const isUnavailable = code === 'IDENTITY_UNAVAILABLE';
    super({
      appErrorType: 'S3_MEDIA_INTEGRITY_ERROR',
      code,
      message,
      status: options.status ?? (isUnavailable ? 503 : 403),
      exposure: options.exposure ?? (isUnavailable ? 'internal' : 'public'),
      publicMessage: options.publicMessage ?? (isUnavailable ? 'Media storage verification failed' : 'The requested media resource is not allowed'),
      retryable: false,
      details: options.details,
      parentError: options.parentError,
    });
  }
}

/** Raised when an upstream S3 HTTP request, transport call, or response payload fails. */
export class S3MediaUpstreamError extends S3MediaError {
  readonly upstreamStatus?: number;

  constructor(message: string, options: IS3MediaUpstreamErrorOptions = {}) {
    const code = options.code ?? 'IDENTITY_UNAVAILABLE';
    const isForbidden = code === 'FORBIDDEN';
    super({
      appErrorType: 'S3_MEDIA_UPSTREAM_ERROR',
      code,
      message,
      status: options.status ?? (isForbidden ? 403 : 503),
      exposure: options.exposure ?? (isForbidden ? 'public' : 'internal'),
      publicMessage: options.publicMessage ?? (isForbidden ? 'The requested media resource is not allowed' : 'Media storage is temporarily unavailable'),
      retryable: options.retryable ?? !isForbidden,
      details: {
        ...(options.upstreamStatus !== undefined ? { upstreamStatus: options.upstreamStatus } : {}),
        ...options.details,
      },
      parentError: options.parentError,
    });
    this.upstreamStatus = options.upstreamStatus;
  }

  static fromStatus(operation: string, status: number): S3MediaUpstreamError {
    const isServerError = status >= 500;
    return new S3MediaUpstreamError(`S3 ${operation} failed with HTTP ${status}`, {
      code: isServerError ? 'IDENTITY_UNAVAILABLE' : 'FORBIDDEN',
      status: isServerError ? 503 : 403,
      upstreamStatus: status,
      retryable: isServerError,
    });
  }

  static network(operation: string, parentError: Error): S3MediaUpstreamError {
    return new S3MediaUpstreamError(`S3 ${operation} transport failure: ${parentError.message}`, {
      code: 'IDENTITY_UNAVAILABLE',
      status: 503,
      retryable: true,
      parentError,
    });
  }
}
