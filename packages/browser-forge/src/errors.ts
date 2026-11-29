import { AppError } from '@mosetta/core';
import type { IAppErrorOptions, TAppErrorExposure } from '@mosetta/core';

/** Stable `AppError` type tags emitted by `@mosetta/browser-forge`. */
export type TBrowserForgeErrorType
  = | 'BROWSER_FORGE_ERROR'
    | 'FORGE_LOCK_ERROR'
    | 'FORGE_FS_ERROR'
    | 'FORGE_BUILD_ERROR';

export interface IBrowserForgeErrorOptions {
  readonly appErrorType?: TBrowserForgeErrorType;
  readonly message: string;
  readonly code?: string;
  readonly status?: number;
  readonly exposure?: TAppErrorExposure;
  readonly publicMessage?: string;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
}

export interface IForgeErrorMetadata {
  readonly code?: string;
  readonly status?: number;
  readonly exposure?: TAppErrorExposure;
  readonly publicMessage?: string;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
}

/**
 * Base domain error for `@mosetta/browser-forge`.
 * Extends `AppError` with a stable `appErrorType` tag and optional POSIX/subsystem `code`.
 */
export class BrowserForgeError extends AppError {
  readonly code?: string;

  constructor(options: IBrowserForgeErrorOptions) {
    const appOptions: IAppErrorOptions = {
      appErrorType: options.appErrorType ?? 'BROWSER_FORGE_ERROR',
      message: options.message,
      status: options.status ?? 500,
      exposure: options.exposure ?? 'internal',
      publicMessage: options.publicMessage,
      retryable: options.retryable,
      details: options.details,
      parentError: options.parentError,
    };
    super(appOptions);
    this.code = options.code;
  }
}

/** Raised on lockfile resolution, npm registry fetch, tarball download, or SRI integrity failures. */
export class ForgeLockError extends BrowserForgeError {
  constructor(message: string, options: IForgeErrorMetadata = {}) {
    super({
      appErrorType: 'FORGE_LOCK_ERROR',
      message,
      code: options.code,
      status: options.status ?? 502,
      exposure: options.exposure ?? 'internal',
      publicMessage: options.publicMessage,
      retryable: options.retryable ?? false,
      details: options.details,
      parentError: options.parentError,
    });
  }
}

/** Raised by `MutableMemoryFileSystem` on virtual filesystem failures (e.g. `ENOENT`). */
export class ForgeFsError extends BrowserForgeError {
  readonly code: string;

  constructor(message: string, options: IForgeErrorMetadata = {}) {
    const code = options.code ?? 'EIO';
    super({
      appErrorType: 'FORGE_FS_ERROR',
      message,
      code,
      status: options.status ?? (code === 'ENOENT' ? 404 : 500),
      exposure: options.exposure ?? 'internal',
      publicMessage: options.publicMessage,
      retryable: options.retryable ?? false,
      details: options.details,
      parentError: options.parentError,
    });
    this.code = code;
  }

  static enoent(target: string): ForgeFsError {
    return new ForgeFsError(`ENOENT: ${target}`, {
      code: 'ENOENT',
      status: 404,
      details: { path: target },
    });
  }
}

/** Raised on worker RPC, null-origin sandbox evaluation, crypto shim, or build lifecycle failures. */
export class ForgeBuildError extends BrowserForgeError {
  constructor(message: string, options: IForgeErrorMetadata = {}) {
    super({
      appErrorType: 'FORGE_BUILD_ERROR',
      message,
      code: options.code,
      status: options.status ?? 500,
      exposure: options.exposure ?? 'internal',
      publicMessage: options.publicMessage,
      retryable: options.retryable ?? false,
      details: options.details,
      parentError: options.parentError,
    });
  }
}
