import { AppError } from '@mosetta/core';
import type { IAppErrorOptions, TAppErrorExposure } from '@mosetta/core';

export interface IHostPlatformErrorOptions {
  readonly appErrorType: string;
  readonly message: string;
  readonly status?: number;
  readonly exposure?: TAppErrorExposure;
  readonly publicMessage?: string;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
}

/** Base domain error for portable Mosetta host and platform services. */
export class HostPlatformError extends AppError {
  constructor(options: IHostPlatformErrorOptions) {
    const appOptions: IAppErrorOptions = {
      appErrorType: options.appErrorType,
      message: options.message,
      status: options.status ?? 500,
      exposure: options.exposure ?? 'internal',
      publicMessage: options.publicMessage,
      retryable: options.retryable,
      details: options.details,
      parentError: options.parentError,
    };
    super(appOptions);
  }
}

/** Raised when host, API, or platform configuration is missing or malformed. */
export class HostPlatformConfigError extends HostPlatformError {
  constructor(message: string, parentError?: Error) {
    super({
      appErrorType: 'HOST_PLATFORM_CONFIG_ERROR',
      message,
      status: 500,
      exposure: 'internal',
      parentError,
    });
  }
}

/** Raised when an input or protocol argument fails validation at the host/platform boundary. */
export class HostPlatformValidationError extends HostPlatformError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super({
      appErrorType: 'HOST_PLATFORM_VALIDATION_ERROR',
      message,
      status: 400,
      exposure: 'public',
      details,
    });
  }
}

/** Raised on optimistic-concurrency or uniqueness conflicts in host/platform state. */
export class HostPlatformConflictError extends HostPlatformError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super({
      appErrorType: 'HOST_PLATFORM_CONFLICT',
      message,
      status: 409,
      exposure: 'public',
      details,
    });
  }
}

/** Raised when an upstream host/platform dependency or schema is temporarily unavailable. */
export class HostPlatformUnavailableError extends HostPlatformError {
  constructor(message: string, parentError?: Error) {
    super({
      appErrorType: 'HOST_PLATFORM_UNAVAILABLE',
      message,
      status: 503,
      exposure: 'internal',
      retryable: true,
      parentError,
    });
  }
}
