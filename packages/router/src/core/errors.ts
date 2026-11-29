import { AppError } from '@mosetta/core';
import type { IAppErrorOptions } from '@mosetta/core';

export interface IRouterErrorOptions extends Omit<IAppErrorOptions, 'appErrorType'> {
  readonly appErrorType?: string;
}

/** Package-level application error for @mosetta/router protocol and isolate failures. */
export class RouterError extends AppError {
  constructor(message: string, options: Omit<IRouterErrorOptions, 'message'> = {}) {
    super({
      ...options,
      appErrorType: options.appErrorType ?? 'ROUTER_ERROR',
      message,
    });
  }
}
