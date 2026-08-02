export interface IWithError {
  readonly error?: AppError;
}

export abstract class AppError extends Error {
  readonly appErrorType: string;

  readonly message: string;

  readonly parentError?: Error;

  static isAppError<T extends AppError>(
    error: unknown,
    type: T['appErrorType'],
  ): error is T {
    if (error && typeof error === 'object' && 'appErrorType' in error) {
      return error.appErrorType === type;
    }

    return false;
  }

  protected constructor({
    appErrorType,
    message = 'app error',
    parentError,
  }: {
    readonly appErrorType: string;
    readonly message?: string;
    readonly parentError?: Error;
  }) {
    super(`[${appErrorType}] ${message}`);

    this.appErrorType = appErrorType;
    this.message = message;
    this.parentError = parentError;
  }

  isMe(error: unknown): error is this {
    return AppError.isAppError(error, this.appErrorType);
  }
}
