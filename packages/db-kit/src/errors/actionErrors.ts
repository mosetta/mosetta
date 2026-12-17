import { CallerFetchError } from '@mosetta/server-action/core';

/**
 * Typed HTTP error constructors over `CallerFetchError` for Mosetta Server Actions and stores.
 */
export class ActionErrors {
  static badRequest(code: string, message: string): CallerFetchError {
    return new CallerFetchError(400, code, message);
  }

  static forbidden(code: string, message: string): CallerFetchError {
    return new CallerFetchError(403, code, message);
  }

  static notFound(code: string, message: string): CallerFetchError {
    return new CallerFetchError(404, code, message);
  }

  static conflict(code: string, message: string): CallerFetchError {
    return new CallerFetchError(409, code, message);
  }

  static preconditionFailed(code: string, message: string): CallerFetchError {
    return new CallerFetchError(412, code, message);
  }

  static unavailable(code: string, message: string): CallerFetchError {
    return new CallerFetchError(503, code, message);
  }
}

/**
 * Runs a storage operation, preserving already-thrown `CallerFetchError` instances and wrapping
 * unexpected database or runtime failures into a `503` `CallerFetchError`.
 */
export async function withStoreErrors<T>(
  code: string,
  message: string,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (caught) {
    if (caught instanceof CallerFetchError) throw caught;
    throw ActionErrors.unavailable(code, message);
  }
}
