import { AppError } from '@mosetta/core';
import type { IAppErrorOptions } from '@mosetta/core';

/** Stable conflict codes raised when ensuring a project tile palette. */
export type TPaletteEnsureConflictCode
  = | 'BRAND_TAKEN'
    | 'PALETTE_ID_CONFLICT'
    | 'INVALID_BRAND'
    | 'INVALID_PALETTE_ID';

/** Stable domain error codes emitted by `@mosetta/tenancy`. */
export type TTenancyErrorCode = TPaletteEnsureConflictCode | 'STORAGE_ERROR';

/** Stable `AppError` type tags emitted by `@mosetta/tenancy`. */
export type TTenancyAppErrorType
  = | 'TENANCY_PALETTE_CONFLICT'
    | 'TENANCY_STORAGE_ERROR';

export interface ITenancyErrorOptions extends IAppErrorOptions {
  readonly appErrorType: TTenancyAppErrorType;
  readonly code: TTenancyErrorCode;
  readonly status: number;
}

export interface ITenancyErrorMetadata {
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
  readonly publicMessage?: string;
}

/**
 * Base error for all domain and storage failures in `@mosetta/tenancy`.
 * Extends `AppError` with a stable `appErrorType`, boundary `status`, and tenancy `code`.
 */
export abstract class TenancyError extends AppError {
  readonly code: TTenancyErrorCode;

  readonly status: number;

  protected constructor(options: ITenancyErrorOptions) {
    super(options);
    this.code = options.code;
    this.status = options.status;
  }
}

/** Raised when claiming or ensuring a project tile palette conflicts with brand or GUID ownership. */
export class PaletteEnsureConflictError extends TenancyError {
  readonly status = 409;

  readonly code: TPaletteEnsureConflictCode;

  constructor(code: TPaletteEnsureConflictCode, message: string, options: ITenancyErrorMetadata = {}) {
    super({
      appErrorType: 'TENANCY_PALETTE_CONFLICT',
      code,
      message,
      status: 409,
      exposure: 'public',
      publicMessage: options.publicMessage ?? message,
      retryable: false,
      details: options.details,
      parentError: options.parentError,
    });
    this.code = code;
  }
}

/** Raised when a tenancy storage invariant or persistence operation unexpectedly fails. */
export class TenancyStorageError extends TenancyError {
  constructor(message: string, options: ITenancyErrorMetadata = {}) {
    super({
      appErrorType: 'TENANCY_STORAGE_ERROR',
      code: 'STORAGE_ERROR',
      message,
      status: 500,
      exposure: 'internal',
      publicMessage: options.publicMessage ?? 'The tenancy registry is unavailable',
      retryable: true,
      details: options.details,
      parentError: options.parentError,
    });
  }
}
