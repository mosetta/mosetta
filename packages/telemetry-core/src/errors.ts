import { AppError } from '@mosetta/core';
import type { IAppErrorOptions, TAppErrorExposure } from '@mosetta/core';

export type TTelemetryIngestErrorCode
  = | 'TELEMETRY_INGEST_ERROR'
    | 'PAYLOAD_TOO_LARGE'
    | 'INVALID_JSON'
    | 'INVALID_TOKEN'
    | 'UNAUTHORIZED'
    | 'RATE_LIMITED'
    | 'MISSING_PROJECT_ID'
    | 'MISSING_SECRET'
    | 'INVALID_SCHEMA';

export interface ITelemetryIngestErrorOptions {
  readonly code?: TTelemetryIngestErrorCode;
  readonly status?: number;
  readonly exposure?: TAppErrorExposure;
  readonly publicMessage?: string;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
}

/**
 * Base domain error for all exceptions raised by `@mosetta/telemetry-core`.
 * Extends `AppError` so boundary gates can classify public vs internal failures without `instanceof`.
 */
export abstract class TelemetryError extends AppError {
  protected constructor(options: IAppErrorOptions) {
    super(options);
  }
}

/** Raised for telemetry ingest gateway, schema definition, or standalone server configuration errors. */
export class TelemetryIngestError extends TelemetryError {
  constructor(message: string, options: ITelemetryIngestErrorOptions = {}) {
    super({
      appErrorType: options.code ?? 'TELEMETRY_INGEST_ERROR',
      message,
      status: options.status ?? 400,
      exposure: options.exposure ?? 'public',
      publicMessage: options.publicMessage,
      retryable: options.retryable,
      details: options.details,
      parentError: options.parentError,
    });
  }

  static payloadTooLarge(message = 'Payload exceeds maximum allowed size'): TelemetryIngestError {
    return new TelemetryIngestError(message, {
      code: 'PAYLOAD_TOO_LARGE',
      status: 413,
      exposure: 'public',
    });
  }

  static invalidJson(parentError?: Error): TelemetryIngestError {
    return new TelemetryIngestError('Invalid JSON payload', {
      code: 'INVALID_JSON',
      status: 400,
      exposure: 'public',
      parentError,
    });
  }

  static invalidSchema(message: string): TelemetryIngestError {
    return new TelemetryIngestError(message, {
      code: 'INVALID_SCHEMA',
      status: 400,
      exposure: 'public',
    });
  }

  static missingSecret(): TelemetryIngestError {
    return new TelemetryIngestError('TELEMETRY_INGEST_SECRET is required', {
      code: 'MISSING_SECRET',
      status: 500,
      exposure: 'internal',
    });
  }
}
