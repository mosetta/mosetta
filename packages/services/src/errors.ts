import { AppError } from '@mosetta/core';
import type { IAppErrorOptions, TAppErrorExposure } from '@mosetta/core';

/**
 * Base error for all domain exceptions raised by `@mosetta/services`.
 * Always carries a stable `appErrorType` tag and boundary exposure metadata.
 */
export abstract class ServiceError extends AppError {
  protected constructor(options: IAppErrorOptions) {
    super(options);
  }
}

/**
 * Raised when a human service call targets a publisher that is not a trusted
 * same-installation project available over the private bridge.
 */
export class ExternalServiceUnavailableError extends ServiceError {
  constructor(parentError?: Error) {
    super({
      appErrorType: 'PRIVATE_SERVICE_UNAVAILABLE',
      message: 'Human service calls require a trusted same-installation publisher.',
      status: 501,
      exposure: 'public',
      parentError,
    });
  }
}

/** Options for constructing a `ServiceProtocolError`. */
export interface IServiceProtocolErrorOptions {
  readonly appErrorType?: string;
  readonly message: string;
  readonly status?: number;
  readonly exposure?: TAppErrorExposure;
  readonly publicMessage?: string;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
}

/**
 * Raised for service protocol, handshake, or management-adapter invariant failures
 * that are not represented as HTTP refusal responses.
 */
export class ServiceProtocolError extends ServiceError {
  constructor(options: IServiceProtocolErrorOptions) {
    super({
      appErrorType: options.appErrorType ?? 'SERVICE_PROTOCOL_ERROR',
      message: options.message,
      status: options.status ?? 500,
      exposure: options.exposure ?? 'internal',
      publicMessage: options.publicMessage,
      retryable: options.retryable,
      details: options.details,
      parentError: options.parentError,
    });
  }
}
