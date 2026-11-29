import { AppError } from '@mosetta/core';
import type { IAppErrorOptions } from '@mosetta/core';

/** Base error for all backup, restore, encryption, and portability failures in `@mosetta/backup`. */
export abstract class BackupError extends AppError {
  protected constructor(options: IAppErrorOptions) {
    super(options);
  }
}

export interface IBackupErrorOptions {
  readonly status?: number;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
}

/** Raised when backup configuration, endpoints, or arguments are invalid. */
export class BackupConfigError extends BackupError {
  constructor(message: string, options: IBackupErrorOptions = {}) {
    super({
      appErrorType: 'BACKUP_CONFIG_ERROR',
      message,
      status: options.status ?? 400,
      exposure: 'internal',
      retryable: false,
      details: options.details,
      parentError: options.parentError,
    });
  }
}

/** Raised when encrypting or decrypting a backup secret envelope fails. */
export class BackupCryptoError extends BackupError {
  constructor(message: string, options: IBackupErrorOptions = {}) {
    super({
      appErrorType: 'BACKUP_CRYPTO_ERROR',
      message,
      status: options.status ?? 400,
      exposure: 'internal',
      retryable: false,
      details: options.details,
      parentError: options.parentError,
    });
  }
}

/** Raised when a snapshot or site archive fails SHA-256, manifest, or SQLite integrity checks. */
export class BackupIntegrityError extends BackupError {
  constructor(message: string, options: IBackupErrorOptions = {}) {
    super({
      appErrorType: 'BACKUP_INTEGRITY_ERROR',
      message,
      status: options.status ?? 422,
      exposure: 'internal',
      retryable: false,
      details: options.details,
      parentError: options.parentError,
    });
  }
}

/** Raised when S3 or sqld network operations fail during backup, restore, export, or import. */
export class BackupTransportError extends BackupError {
  constructor(message: string, options: IBackupErrorOptions = {}) {
    super({
      appErrorType: 'BACKUP_TRANSPORT_ERROR',
      message,
      status: options.status ?? 502,
      exposure: 'internal',
      retryable: options.retryable ?? true,
      details: options.details,
      parentError: options.parentError,
    });
  }
}
