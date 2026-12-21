import { AppError } from '@mosetta/core';
import type { IAppErrorOptions, TAppErrorExposure } from '@mosetta/core';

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

/** Raised when a project database binding is missing. */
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
