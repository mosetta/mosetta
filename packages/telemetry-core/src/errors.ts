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

export type TTelemetryStorageErrorCode
  = | 'TELEMETRY_STORAGE_ERROR'
    | 'CLICKHOUSE_HTTP_ERROR'
    | 'REMOTE_READ_ERROR';

export interface ITelemetryIngestErrorOptions {
  readonly code?: TTelemetryIngestErrorCode;
  readonly status?: number;
  readonly exposure?: TAppErrorExposure;
  readonly publicMessage?: string;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
}

export interface ITelemetryStorageErrorOptions {
  readonly code?: TTelemetryStorageErrorCode;
  readonly status?: number;
  readonly httpStatus?: number;
  readonly exposure?: TAppErrorExposure;
  readonly publicMessage?: string;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
}

/**
 * Base domain error for all exceptions raised by `@mosetta/telemetry`.
 * Extends `AppError` so boundary gates can classify public vs internal failures without `instanceof`.
 */
export abstract class TelemetryError extends AppError {
  protected constructor(options: IAppErrorOptions) {
    super(options);
  }
}

/** Raised when a telemetry query expression fails lexing, parsing, or semantic validation. */
export class TelemetryQueryError extends TelemetryError {
  readonly offset: number;

  constructor(message: string, offset = 0, parentError?: Error) {
    super({
      appErrorType: 'INVALID_QUERY',
      message,
      status: 400,
      exposure: 'public',
      details: { offset },
      parentError,
    });
    this.offset = offset;
  }
}

/** Raised when a user query exceeds the shared MQL or ClickHouse resource budget. */
export class TelemetryQueryLimitError extends TelemetryError {
  constructor() {
    super({
      appErrorType: 'QUERY_LIMIT_EXCEEDED',
      message: 'Telemetry query exceeded its resource budget. Narrow the time window or add a filter.',
      status: 422,
      exposure: 'public',
    });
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

/** Raised when a remote telemetry backend (ClickHouse or HTTP ingest reader) fails. */
export class TelemetryStorageError extends TelemetryError {
  readonly httpStatus?: number;

  constructor(message: string, options: ITelemetryStorageErrorOptions = {}) {
    super({
      appErrorType: options.code ?? 'TELEMETRY_STORAGE_ERROR',
      message,
      status: options.status ?? 502,
      exposure: options.exposure ?? 'internal',
      publicMessage: options.publicMessage ?? 'Telemetry storage backend failed',
      retryable: options.retryable ?? true,
      details: options.details,
      parentError: options.parentError,
    });
    this.httpStatus = options.httpStatus;
  }

  static clickhouseHttp(status: number, bodySnippet: string): TelemetryStorageError {
    return new TelemetryStorageError(`ClickHouse HTTP ${status}: ${bodySnippet.slice(0, 400)}`, {
      code: 'CLICKHOUSE_HTTP_ERROR',
      status: 502,
      httpStatus: status,
      exposure: 'internal',
      retryable: status >= 500 || status === 429,
    });
  }

  static remoteRead(label: string, status: number): TelemetryStorageError {
    return new TelemetryStorageError(`${label} (${status})`, {
      code: 'REMOTE_READ_ERROR',
      status: 502,
      httpStatus: status,
      exposure: 'internal',
      retryable: status >= 500 || status === 429,
    });
  }
}
