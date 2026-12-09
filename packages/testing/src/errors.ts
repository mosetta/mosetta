import { AppError } from '@mosetta/core';
import type { IAppErrorOptions } from '@mosetta/core';

export type TTestingErrorType
  = | 'TESTING_SQLITE_PARAM'
    | 'TESTING_DISPOSED'
    | 'TESTING_TARGET_NOT_FOUND'
    | 'TESTING_WAIT_TIMEOUT'
    | 'TESTING_DI_GRAPH_INVALID';

/** Base error raised by `@mosetta/testing` helpers. */
export class TestingError extends AppError {
  constructor(
    appErrorType: TTestingErrorType,
    message: string,
    options?: Omit<IAppErrorOptions, 'appErrorType' | 'message'>,
  ) {
    super({ ...options, appErrorType, message });
    this.name = 'TestingError';
  }
}
