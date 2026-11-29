import { AppError } from '@mosetta/core';
import type { IAppErrorOptions, TAppErrorExposure } from '@mosetta/core';

/**
 * Base error for all domain exceptions raised by `@mosetta/server`.
 * Always carries a stable `appErrorType` tag and boundary exposure metadata.
 */
export abstract class ServerError extends AppError {
  protected constructor(options: IAppErrorOptions) {
    super(options);
  }
}

/** Options for constructing a `ServerProtocolError`. */
export interface IServerProtocolErrorOptions {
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
 * Raised for server protocol, payload validation, recomposition, or size-limit
 * failures across the factory gate and SSR runtime.
 */
export class ServerProtocolError extends ServerError {
  constructor(options: IServerProtocolErrorOptions) {
    super({
      appErrorType: options.appErrorType ?? 'SERVER_PROTOCOL_ERROR',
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

/** Raised when fetched or cached artifact bytes do not match their pinned SRI digest. */
export class ArtifactIntegrityMismatch extends ServerError {
  constructor(message = 'The artifact bytes do not match the pinned integrity', parentError?: Error) {
    super({
      appErrorType: 'ARTIFACT_INTEGRITY_MISMATCH',
      message,
      status: 502,
      exposure: 'internal',
      parentError,
    });
  }
}

/** Raised when a site's blueprint manifest cannot be read (store failure, never absence). */
export class BlueprintManifestUnreadable extends ServerError {
  constructor(message: string, parentError?: Error) {
    super({
      appErrorType: 'BLUEPRINT_MANIFEST_UNREADABLE',
      message,
      status: 503,
      exposure: 'internal',
      retryable: true,
      parentError,
    });
  }
}

/** Raised when the host's root sealing key cannot be loaded or has an invalid length. */
export class SealingKeyError extends ServerError {
  constructor(message: string, parentError?: Error) {
    super({
      appErrorType: 'SEALING_KEY_ERROR',
      message,
      status: 500,
      exposure: 'internal',
      parentError,
    });
  }
}

/** Raised when a secret name, scope, project id, or value violates validation rules. */
export class SecretValidationError extends ServerError {
  constructor(message: string, parentError?: Error) {
    super({
      appErrorType: 'SECRET_VALIDATION_ERROR',
      message,
      status: 400,
      exposure: 'public',
      parentError,
    });
  }
}

/** Raised when a backing secrets store fails to read or write an entry. */
export class SecretStoreError extends ServerError {
  constructor(message: string, parentError?: Error) {
    super({
      appErrorType: 'SECRET_STORE_ERROR',
      message,
      status: 502,
      exposure: 'internal',
      retryable: true,
      parentError,
    });
  }
}

/** Raised when an SSR render exceeds its abort timeout or hard deadline. */
export class SsrTimeoutError extends ServerError {
  constructor(message: string) {
    super({
      appErrorType: 'SSR_TIMEOUT',
      message,
      status: 504,
      exposure: 'internal',
      retryable: true,
    });
  }
}

/** Raised when a SQLite query parameter has an unsupported JavaScript value type. */
export class DatabaseParameterError extends ServerError {
  constructor(message: string) {
    super({
      appErrorType: 'INVALID_DATABASE_PARAMETER',
      message,
      status: 400,
      exposure: 'public',
    });
  }
}
