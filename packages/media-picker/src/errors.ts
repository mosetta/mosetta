import { AppError } from '@mosetta/core';

/** Base error class for `@mosetta/media-picker` client and UI failures. */
export class MediaPickerError extends AppError {
  constructor(options: {
    readonly appErrorType: string;
    readonly message: string;
    readonly status?: number;
    readonly details?: Record<string, unknown>;
    readonly parentError?: Error;
  }) {
    super({
      ...options,
      exposure: 'public',
    });
  }
}

/** Raised when a media HTTP request fails on the host boundary. */
export class MediaPickerRequestError extends MediaPickerError {
  constructor(message: string, status = 500, details?: Record<string, unknown>) {
    super({ appErrorType: 'MEDIA_PICKER_REQUEST_FAILED', message, status, details });
  }
}

/** Raised when deleting a file is blocked by active references (HTTP 409 MEDIA_IN_USE). */
export class MediaPickerConflictError extends MediaPickerError {
  constructor(message: string, details?: Record<string, unknown>) {
    super({ appErrorType: 'MEDIA_PICKER_CONFLICT', message, status: 409, details });
  }
}

/** Raised when a selected file or media reference fails client-side validation. */
export class MediaPickerValidationError extends MediaPickerError {
  constructor(message: string) {
    super({ appErrorType: 'MEDIA_PICKER_INVALID', message, status: 400 });
  }
}
