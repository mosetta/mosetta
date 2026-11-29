import { AppError } from '@mosetta/core';

export type TRuntimeErrorType
  = | 'RUNTIME_PAGE_CONTENT_MISSING'
    | 'RUNTIME_ROOT_MODULE_FAILED'
    | 'RUNTIME_ROOT_ELEMENT_MISSING';

export interface IRuntimeErrorOptions {
  readonly appErrorType: TRuntimeErrorType;
  readonly message: string;
  readonly parentError?: Error;
  readonly details?: Readonly<Record<string, unknown>>;
}

/**
 * Domain error for fatal browser runtime and bootstrap invariants.
 */
export class RuntimeError extends AppError {
  constructor(options: IRuntimeErrorOptions) {
    super({
      appErrorType: options.appErrorType,
      message: options.message,
      parentError: options.parentError,
      details: options.details,
      exposure: 'internal',
    });
    this.name = 'RuntimeError';
  }

  static pageContentMissing(): RuntimeError {
    return new RuntimeError({
      appErrorType: 'RUNTIME_PAGE_CONTENT_MISSING',
      message: '[mosetta] #pageContent not found',
    });
  }

  static rootModuleFailed(cause?: Error): RuntimeError {
    const reason = cause ? cause.message : 'missing from the page tree';
    return new RuntimeError({
      appErrorType: 'RUNTIME_ROOT_MODULE_FAILED',
      message: `[mosetta] root module failed: ${reason}`,
      parentError: cause,
    });
  }

  static rootElementMissing(): RuntimeError {
    return new RuntimeError({
      appErrorType: 'RUNTIME_ROOT_ELEMENT_MISSING',
      message: '[mosetta] #root not found',
    });
  }
}
