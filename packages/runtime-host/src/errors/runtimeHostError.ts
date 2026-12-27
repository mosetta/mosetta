import { AppError } from '@mosetta/core';
import type { IAppErrorOptions } from '@mosetta/core';

export type TRuntimeHostErrorCode
  = | 'BINARY_NOT_FOUND'
    | 'STARTUP_FAILED'
    | 'STARTUP_TIMEOUT'
    | 'CONTROL_HTTP_ERROR'
    | 'PROCESS_EXITED'
    | 'SHUTDOWN_FAILED'
    | 'BUNDLE_BUILD_FAILED'
    | 'SECRETS_UNAVAILABLE'
    | 'CAPABILITY_FORBIDDEN';

/** Domain exception thrown by `@mosetta/runtime-host` control plane operations. */
export class RuntimeHostError extends AppError {
  readonly code: TRuntimeHostErrorCode;

  constructor(
    code: TRuntimeHostErrorCode,
    message: string,
    options: Omit<IAppErrorOptions, 'appErrorType' | 'message'> = {},
  ) {
    super({
      ...options,
      message,
      appErrorType: `RUNTIME_HOST_${code}`,
      exposure: options.exposure ?? 'internal',
    });
    this.name = 'RuntimeHostError';
    this.code = code;
  }
}
