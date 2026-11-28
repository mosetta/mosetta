import { AppError } from '@mosetta/core';
import type { IAppErrorOptions, TAppErrorExposure } from '@mosetta/core';

/** Base error for all domain, transport, and migration failures raised by `@mosetta/sqlite-http`. */
export abstract class SqliteHttpError extends AppError {
  protected constructor(options: IAppErrorOptions) {
    super(options);
  }
}

export interface IHranaErrorOptions {
  readonly appErrorType?: string;
  readonly code?: string;
  readonly status?: number;
  readonly exposure?: TAppErrorExposure;
  readonly publicMessage?: string;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
}

/** Error raised by Hrana HTTP transport, SQLite execution, or namespace provisioning. */
export class HranaError extends SqliteHttpError {
  readonly code?: string;

  constructor(message: string, options: IHranaErrorOptions = {}) {
    const details = options.code !== undefined
      ? { ...options.details, code: options.code }
      : options.details;
    const inferredRetryable = HranaError.inferRetryable(options.status, options.code);

    super({
      appErrorType: options.appErrorType ?? 'HRANA_ERROR',
      message,
      status: options.status,
      exposure: options.exposure ?? 'internal',
      publicMessage: options.publicMessage,
      retryable: options.retryable ?? inferredRetryable,
      details,
      parentError: options.parentError,
    });
    this.code = options.code;
  }

  private static inferRetryable(status?: number, code?: string): boolean | undefined {
    if (status !== undefined) {
      return status === 429 || status >= 500;
    }
    if (code !== undefined) {
      return /BUSY|LOCKED/i.test(code);
    }
    return undefined;
  }
}

export interface ISqliteValidationErrorOptions {
  readonly field?: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
}

/** Error raised when SQL parameters, identifiers, statements, or pool configuration fail validation. */
export class SqliteValidationError extends SqliteHttpError {
  readonly field?: string;

  constructor(message: string, options: ISqliteValidationErrorOptions = {}) {
    const details = options.field !== undefined
      ? { ...options.details, field: options.field }
      : options.details;

    super({
      appErrorType: 'SQLITE_VALIDATION_ERROR',
      message,
      status: 400,
      exposure: 'internal',
      retryable: false,
      details,
      parentError: options.parentError,
    });
    this.field = options.field;
  }
}

export interface ISqliteMigrationErrorOptions {
  readonly migrationName?: string;
  readonly status?: number;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
}

/** Error raised when SQL migration validation or atomic migration execution fails. */
export class SqliteMigrationError extends SqliteHttpError {
  readonly migrationName?: string;

  constructor(message: string, options: ISqliteMigrationErrorOptions = {}) {
    const details = options.migrationName !== undefined
      ? { ...options.details, migrationName: options.migrationName }
      : options.details;

    super({
      appErrorType: 'SQLITE_MIGRATION_ERROR',
      message,
      status: options.status ?? 500,
      exposure: 'internal',
      retryable: options.retryable ?? false,
      details,
      parentError: options.parentError,
    });
    this.migrationName = options.migrationName;
  }
}
