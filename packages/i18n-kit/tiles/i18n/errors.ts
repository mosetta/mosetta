import { AppError } from '@mosetta/core';
import type { IAppErrorOptions } from '@mosetta/core';

/** Base error for all `@mosetta/i18n-kit` domain failures. */
export abstract class I18nError extends AppError {
  protected constructor(options: IAppErrorOptions) {
    super(options);
  }
}

export interface II18nTranslateErrorOptions {
  readonly message: string;
  readonly status?: number;
  readonly parentError?: Error;
}

/** Raised when a translation batch request fails or returns an invalid payload. */
export class I18nTranslateError extends I18nError {
  constructor({ message, status, parentError }: II18nTranslateErrorOptions) {
    super({
      appErrorType: 'I18N_TRANSLATE_FAILED',
      message,
      status,
      exposure: 'public',
      publicMessage: message,
      parentError,
    });
  }
}

/** Raised when the author selects another block before an async translation run completes. */
export class I18nSelectionMovedError extends I18nError {
  constructor() {
    const message = 'the selection moved while translating — nothing was written';
    super({
      appErrorType: 'I18N_SELECTION_MOVED',
      message,
      exposure: 'public',
      publicMessage: message,
    });
  }
}
