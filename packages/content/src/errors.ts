import { AppError } from '@mosetta/core';
import type { IAppErrorOptions, TAppErrorExposure } from '@mosetta/core';

/**
 * Base domain error for all exceptions raised by `@mosetta/content`.
 * Carries a stable `appErrorType` tag and boundary exposure metadata.
 */
export abstract class ContentBaseError extends AppError {
  protected constructor(options: IAppErrorOptions) {
    super(options);
  }
}

export interface IContentInvariantOptions {
  readonly status?: number;
  readonly exposure?: TAppErrorExposure;
  readonly publicMessage?: string;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
}

/**
 * Domain error for content media, digest, translation, and invariant validation failures.
 */
export class ContentInvariantError extends ContentBaseError {
  constructor(
    appErrorType: string,
    message: string,
    options: IContentInvariantOptions = {},
  ) {
    super({
      appErrorType,
      message,
      status: options.status ?? 400,
      exposure: options.exposure ?? 'public',
      publicMessage: options.publicMessage,
      retryable: options.retryable,
      details: options.details,
      parentError: options.parentError,
    });
  }
}
