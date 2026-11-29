import { AppError } from '@mosetta/core';
import type { TAppErrorExposure } from '@mosetta/core';

export interface ICabinetErrorOptions {
  readonly status?: number;
  readonly exposure?: TAppErrorExposure;
  readonly parentError?: Error;
  readonly details?: Readonly<Record<string, unknown>>;
}

/** Domain error raised by cabinet client operations, secrets API calls, and provisioning checks. */
export class CabinetError extends AppError {
  constructor(message: string, options: ICabinetErrorOptions = {}) {
    super({
      appErrorType: 'CABINET_ERROR',
      message,
      status: options.status ?? 500,
      exposure: options.exposure ?? 'public',
      parentError: options.parentError,
      details: options.details,
    });
  }
}
