import { AppError } from '@mosetta/core';
import type { TAppErrorExposure } from '@mosetta/core';

export type TScoutErrorCode
  = | 'SCOUT_INVALID_URL'
    | 'SCOUT_NON_PUBLIC_URL'
    | 'SCOUT_FETCH_FAILED'
    | 'SCOUT_ERROR';

export interface IScoutErrorOptions {
  readonly code?: TScoutErrorCode;
  readonly status?: number;
  readonly exposure?: TAppErrorExposure;
  readonly publicMessage?: string;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
}

/** Domain error for site scouting and address validation failures. */
export class ScoutError extends AppError {
  constructor(message: string, options: IScoutErrorOptions = {}) {
    super({
      appErrorType: options.code ?? 'SCOUT_ERROR',
      message,
      status: options.status ?? 400,
      exposure: options.exposure ?? 'public',
      publicMessage: options.publicMessage,
      retryable: options.retryable,
      details: options.details,
      parentError: options.parentError,
    });
  }

  static invalidAddress(typed: string, parentError?: Error): ScoutError {
    return new ScoutError('not a web address', {
      code: 'SCOUT_INVALID_URL',
      status: 400,
      exposure: 'public',
      details: { input: typed },
      parentError,
    });
  }

  static nonPublicAddress(hostname: string): ScoutError {
    return new ScoutError('not a public web address', {
      code: 'SCOUT_NON_PUBLIC_URL',
      status: 400,
      exposure: 'public',
      details: { hostname },
    });
  }

  static unreachable(host: string, parentError?: Error): ScoutError {
    return new ScoutError(`${host} did not answer`, {
      code: 'SCOUT_FETCH_FAILED',
      status: 502,
      exposure: 'public',
      retryable: true,
      details: { host },
      parentError,
    });
  }
}

export type TScreenshotErrorCode
  = | 'SCREENSHOT_BLOCKED_URL'
    | 'SCREENSHOT_OPEN_FAILED'
    | 'SCREENSHOT_HTTP_ERROR'
    | 'SCREENSHOT_EMPTY'
    | 'SCREENSHOT_TOO_LARGE'
    | 'SCREENSHOT_ERROR';

export interface IScreenshotErrorOptions {
  readonly code?: TScreenshotErrorCode;
  readonly status?: number;
  readonly exposure?: TAppErrorExposure;
  readonly publicMessage?: string;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
}

/** Domain error for browser screenshot capture and validation failures. */
export class ScreenshotError extends AppError {
  constructor(message: string, options: IScreenshotErrorOptions = {}) {
    super({
      appErrorType: options.code ?? 'SCREENSHOT_ERROR',
      message,
      status: options.status ?? 502,
      exposure: options.exposure ?? 'internal',
      publicMessage: options.publicMessage,
      retryable: options.retryable,
      details: options.details,
      parentError: options.parentError,
    });
  }

  static blockedUrl(url: string, parentError: Error): ScreenshotError {
    return new ScreenshotError(`the browser refused ${url}: ${parentError.message}`, {
      code: 'SCREENSHOT_BLOCKED_URL',
      status: 400,
      exposure: 'public',
      retryable: false,
      details: { url },
      parentError,
    });
  }

  static openFailed(url: string, parentError: Error): ScreenshotError {
    return new ScreenshotError(`the browser could not open ${url}: ${parentError.message}`, {
      code: 'SCREENSHOT_OPEN_FAILED',
      status: 502,
      exposure: 'internal',
      retryable: true,
      details: { url },
      parentError,
    });
  }

  static httpFailed(url: string, status: number, snippet: string): ScreenshotError {
    return new ScreenshotError(`the browser could not photograph ${url}: ${status}${snippet ? ` ${snippet}` : ''}`, {
      code: 'SCREENSHOT_HTTP_ERROR',
      status,
      exposure: 'internal',
      retryable: status === 429 || status >= 500,
      details: { url, httpStatus: status },
    });
  }

  static invalidSize(url: string, byteLength: number): ScreenshotError {
    const isTooLarge = byteLength > 0;
    return new ScreenshotError(`the picture of ${url} came ${isTooLarge ? 'too large' : 'empty'}`, {
      code: isTooLarge ? 'SCREENSHOT_TOO_LARGE' : 'SCREENSHOT_EMPTY',
      status: 502,
      exposure: 'internal',
      retryable: false,
      details: { url, byteLength },
    });
  }
}
