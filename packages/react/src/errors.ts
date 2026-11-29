import { AppError } from '@mosetta/core';
import type { TAppErrorExposure } from '@mosetta/core';

export type TReactBindingErrorType
  = | 'REACT_CONTEXT_MISSING'
    | 'REACT_NODE_STATE_MISSING'
    | 'REACT_TILE_NOT_FOUND'
    | 'REACT_TILE_EMPTY'
    | 'REACT_INVALID_TILE_REFERENCE'
    | 'REACT_SETTINGS_DRAFT_MISSING'
    | 'REACT_SERVER_ACTION_MANUAL_SSR'
    | 'REACT_SERVER_ACTION_CALL';

export interface IReactBindingErrorOptions {
  readonly appErrorType: TReactBindingErrorType;
  readonly message: string;
  readonly parentError?: Error;
  readonly status?: number;
  readonly exposure?: TAppErrorExposure;
  readonly details?: Readonly<Record<string, unknown>>;
}

/**
 * Domain error for React binding invariant violations, missing providers, and action refusals.
 */
export class ReactBindingError extends AppError {
  constructor(options: IReactBindingErrorOptions) {
    super({
      appErrorType: options.appErrorType,
      message: options.message,
      parentError: options.parentError,
      status: options.status,
      exposure: options.exposure ?? 'internal',
      details: options.details,
    });
    this.name = 'ReactBindingError';
  }
}

/**
 * A server action call's refusal, thrown where it is awaited: preserves the server's code,
 * message, optional validation issues, and optional HTTP status.
 */
export class ServerActionCallError extends ReactBindingError {
  readonly code: string;

  readonly issues?: readonly unknown[];

  constructor(code: string, message?: string, issues?: readonly unknown[]) {
    super({
      appErrorType: 'REACT_SERVER_ACTION_CALL',
      message: message ?? code,
      exposure: 'public',
      details: issues ? { code, issues } : { code },
    });
    this.name = 'ServerActionCallError';
    this.code = code;
    this.issues = issues;
  }
}
