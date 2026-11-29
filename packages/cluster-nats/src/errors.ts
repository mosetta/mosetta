import { AppError } from '@mosetta/core';
import type { IAppErrorOptions } from '@mosetta/core';

/** Base error for all transport, protocol, and validation failures in `@mosetta/cluster-nats`. */
export abstract class ClusterNatsError extends AppError {
  protected constructor(options: IAppErrorOptions) {
    super(options);
  }
}

export interface INatsErrorOptions {
  readonly status?: number;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
}

/** Raised when connecting to or communicating with the NATS WebSocket endpoint fails. */
export class NatsConnectionError extends ClusterNatsError {
  constructor(message: string, options: INatsErrorOptions = {}) {
    super({
      appErrorType: 'NATS_CONNECTION_ERROR',
      message,
      status: options.status ?? 503,
      exposure: 'internal',
      retryable: options.retryable ?? true,
      details: options.details,
      parentError: options.parentError,
    });
  }
}

/** Raised when NATS server returns an `-ERR` frame or a malformed wire frame is received. */
export class NatsProtocolError extends ClusterNatsError {
  constructor(message: string, options: INatsErrorOptions = {}) {
    super({
      appErrorType: 'NATS_PROTOCOL_ERROR',
      message,
      status: options.status ?? 502,
      exposure: 'internal',
      retryable: options.retryable ?? false,
      details: options.details,
      parentError: options.parentError,
    });
  }
}

/** Raised when a NATS request-reply or flush exceeds its configured timeout. */
export class NatsTimeoutError extends ClusterNatsError {
  constructor(message: string, options: INatsErrorOptions = {}) {
    super({
      appErrorType: 'NATS_TIMEOUT_ERROR',
      message,
      status: options.status ?? 504,
      exposure: 'internal',
      retryable: options.retryable ?? true,
      details: options.details,
      parentError: options.parentError,
    });
  }
}

/** Raised when NATS client options, subjects, or KV keys fail validation. */
export class NatsValidationError extends ClusterNatsError {
  readonly field?: string;

  constructor(message: string, field?: string) {
    super({
      appErrorType: 'NATS_VALIDATION_ERROR',
      message,
      status: 400,
      exposure: 'internal',
      retryable: false,
      details: field ? { field } : undefined,
    });
    this.field = field;
  }
}
