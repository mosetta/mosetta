import { AppError } from '@mosetta/core';
import type { IAppErrorOptions, TAppErrorExposure } from '@mosetta/core';

/**
 * Base domain error for all exceptions thrown by `@mosetta/server-action`.
 * Carries a stable `appErrorType` tag and boundary exposure metadata.
 */
export abstract class ServerActionError extends AppError {
  protected constructor(options: IAppErrorOptions) {
    super(options);
  }
}

export interface IServerActionInvariantOptions {
  readonly status?: number;
  readonly exposure?: TAppErrorExposure;
  readonly publicMessage?: string;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
}

/**
 * Domain error for server-action runtime, database, secret, callback, and MCP invariant failures.
 */
export class ServerActionInvariantError extends ServerActionError {
  constructor(
    appErrorType: string,
    message: string,
    options: IServerActionInvariantOptions = {},
  ) {
    super({
      appErrorType,
      message,
      status: options.status ?? 500,
      exposure: options.exposure ?? 'internal',
      publicMessage: options.publicMessage,
      retryable: options.retryable,
      details: options.details,
      parentError: options.parentError,
    });
  }
}
