import { AppError } from '@mosetta/core';
import type { IAppErrorOptions, TAppErrorExposure } from '@mosetta/core';

/** Stable `AppError` type tags emitted by `@mosetta/vps`. */
export type TVpsAppErrorType
  = | 'VPS_CONFIG_ERROR'
    | 'VPS_RUNTIME_ERROR'
    | 'VPS_IDP_ERROR'
    | 'VPS_STORAGE_ERROR';

export interface IVpsErrorOptions extends IAppErrorOptions {
  readonly appErrorType: TVpsAppErrorType;
}

export interface IVpsErrorMetadata {
  readonly status?: number;
  readonly exposure?: TAppErrorExposure;
  readonly publicMessage?: string;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
}

/**
 * Base domain error for all Layer 1 VPS adapter failures in `@mosetta/vps`.
 */
export abstract class VpsError extends AppError {
  protected constructor(options: IVpsErrorOptions) {
    super(options);
  }
}

/** Raised when VPS environment, host exports, or capability configuration is missing or invalid. */
export class VpsConfigError extends VpsError {
  constructor(message: string, options: IVpsErrorMetadata = {}) {
    super({
      appErrorType: 'VPS_CONFIG_ERROR',
      message,
      status: options.status ?? 500,
      exposure: options.exposure ?? 'internal',
      publicMessage: options.publicMessage ?? 'VPS host configuration is invalid',
      retryable: options.retryable ?? false,
      details: options.details,
      parentError: options.parentError,
    });
  }
}

/** Raised when Deno edge-runtime host APIs, isolate materialization, or capability bridge calls fail. */
export class VpsRuntimeError extends VpsError {
  constructor(message: string, options: IVpsErrorMetadata = {}) {
    super({
      appErrorType: 'VPS_RUNTIME_ERROR',
      message,
      status: options.status ?? 500,
      exposure: options.exposure ?? 'internal',
      publicMessage: options.publicMessage,
      retryable: options.retryable ?? false,
      details: options.details,
      parentError: options.parentError,
    });
  }
}

/** Raised when opt-in local Dev OIDC IdP configuration or key material fails validation. */
export class VpsIdpError extends VpsError {
  constructor(message: string, options: IVpsErrorMetadata = {}) {
    super({
      appErrorType: 'VPS_IDP_ERROR',
      message,
      status: options.status ?? 500,
      exposure: options.exposure ?? 'internal',
      publicMessage: options.publicMessage ?? 'Dev identity provider configuration error',
      retryable: options.retryable ?? false,
      details: options.details,
      parentError: options.parentError,
    });
  }
}

/** Raised when VPS project SQL or storage bindings are unavailable or misconfigured. */
export class VpsStorageError extends VpsError {
  constructor(message: string, options: IVpsErrorMetadata = {}) {
    super({
      appErrorType: 'VPS_STORAGE_ERROR',
      message,
      status: options.status ?? 503,
      exposure: options.exposure ?? 'internal',
      publicMessage: options.publicMessage ?? 'VPS storage binding is unavailable',
      retryable: options.retryable ?? false,
      details: options.details,
      parentError: options.parentError,
    });
  }
}
