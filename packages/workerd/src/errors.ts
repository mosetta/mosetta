import { AppError, Errors } from '@mosetta/core';
import type { IAppErrorOptions, TAppErrorExposure } from '@mosetta/core';
import { noStoreJson } from './devShared';

/** Options for constructing a `WorkerdError`. */
export interface IWorkerdErrorOptions {
  readonly appErrorType: string;
  readonly message: string;
  readonly status?: number;
  readonly exposure?: TAppErrorExposure;
  readonly publicMessage?: string;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
}

/**
 * Base error for all domain exceptions raised by `@mosetta/workerd`.
 * Always carries a stable `appErrorType` tag and boundary exposure metadata.
 */
export class WorkerdError extends AppError {
  constructor(options: IWorkerdErrorOptions) {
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

/** Raised when a project database binding is missing or requires offline inventory. */
export class WorkerdDatabaseError extends WorkerdError {
  constructor(appErrorType: string, message: string, status = 503) {
    super({
      appErrorType,
      message,
      status,
      exposure: 'internal',
    });
  }
}

/** Raised when a local dev secret name is invalid or `.mosetta/secrets.json` cannot be read. */
export class WorkerdSecretError extends WorkerdError {
  constructor(options: IWorkerdErrorOptions) {
    super(options);
  }
}

/** Raised for managed-local content command, authorization, and fence failures. */
export class DevContentFailure extends WorkerdError {
  override readonly status: number;

  readonly code: string;

  constructor(status: number, code: string) {
    super({
      appErrorType: code,
      message: code,
      status,
      exposure: status >= 500 ? 'internal' : 'public',
    });
    this.status = status;
    this.code = code;
  }
}

/** Raised for managed-local project memory command and fence failures. */
export class DevProjectMemoryFailure extends WorkerdError {
  override readonly status: number;

  readonly code: string;

  constructor(status: number, code: string) {
    super({
      appErrorType: code,
      message: code,
      status,
      exposure: status >= 500 ? 'internal' : 'public',
    });
    this.status = status;
    this.code = code;
  }
}

/** Maps a managed-local content error into a `no-store` JSON error response. */
export function devContentFailure(error: unknown): Response {
  const normalized = Errors.toError(error);
  if (normalized instanceof DevContentFailure) {
    return noStoreJson(normalized.status, { error: { code: normalized.code } });
  }
  return noStoreJson(503, { error: { code: 'LOCAL_CONTENT_UNAVAILABLE' } });
}

/** Maps a managed-local project memory error into a `no-store` JSON error response. */
export function devMemoryFailure(error: unknown): Response {
  const normalized = Errors.toError(error);
  if (normalized instanceof DevProjectMemoryFailure) {
    return noStoreJson(normalized.status, { error: { code: normalized.code } });
  }
  return noStoreJson(503, { error: { code: 'LOCAL_MEMORY_UNAVAILABLE' } });
}
