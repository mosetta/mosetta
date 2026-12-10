import { AppError } from '@mosetta/core';
import type { IAppErrorOptions, TAppErrorExposure } from '@mosetta/core';

export interface IEditorErrorOptions {
  readonly appErrorType: string;
  readonly message: string;
  readonly status?: number;
  readonly exposure?: TAppErrorExposure;
  readonly publicMessage?: string;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
}

/** Base domain error for Mosetta visual editor tiles, workbench controllers, and embedded hosts. */
export class EditorError extends AppError {
  constructor(options: IEditorErrorOptions) {
    const appOptions: IAppErrorOptions = {
      appErrorType: options.appErrorType,
      message: options.message,
      status: options.status ?? 500,
      exposure: options.exposure ?? 'public',
      publicMessage: options.publicMessage,
      retryable: options.retryable,
      details: options.details,
      parentError: options.parentError,
    };
    super(appOptions);
  }
}

/** Raised when editor settings, drafts, or form inputs fail validation. */
export class EditorValidationError extends EditorError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super({
      appErrorType: 'EDITOR_VALIDATION_ERROR',
      message,
      status: 400,
      exposure: 'public',
      details,
    });
  }
}

/** Raised when an editor HTTP or server-action call returns an error status or invalid payload. */
export class EditorRequestError extends EditorError {
  readonly traceId?: string;

  constructor(message: string, status = 502, options?: Error | { readonly parentError?: Error; readonly traceId?: string }) {
    const parentError = options instanceof Error ? options : options?.parentError;
    const traceId = options instanceof Error ? undefined : options?.traceId;
    super({
      appErrorType: 'EDITOR_REQUEST_ERROR',
      message,
      status,
      exposure: 'public',
      retryable: status >= 500 || status === 429,
      parentError,
      ...(traceId ? { details: { traceId } } : {}),
    });
    this.traceId = traceId;
  }
}

/** Raised when an optimistic revision or concurrent edit conflict occurs in the editor. */
export class EditorConflictError extends EditorError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super({
      appErrorType: 'EDITOR_CONFLICT',
      message,
      status: 409,
      exposure: 'public',
      details,
    });
  }
}

/** Raised when a required editor host capability or preview bridge is unavailable. */
export class EditorUnavailableError extends EditorError {
  constructor(message: string, parentError?: Error) {
    super({
      appErrorType: 'EDITOR_UNAVAILABLE',
      message,
      status: 503,
      exposure: 'public',
      retryable: true,
      parentError,
    });
  }
}
