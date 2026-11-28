import { AppError } from '@mosetta/core';
import type { IAppErrorOptions } from '@mosetta/core';

/** Base error for all `@mosetta/ui` domain failures. */
export abstract class UiError extends AppError {
  protected constructor(options: IAppErrorOptions) {
    super(options);
  }
}

export interface IDictationErrorOptions {
  readonly message: string;
  readonly status?: number;
  readonly parentError?: Error;
}

/** Raised when remote speech transcription fails or returns an invalid payload. */
export class DictationError extends UiError {
  constructor({ message, status, parentError }: IDictationErrorOptions) {
    super({
      appErrorType: 'UI_DICTATION_ERROR',
      message,
      status,
      exposure: 'public',
      publicMessage: message,
      parentError,
    });
  }
}
