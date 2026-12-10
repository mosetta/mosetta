import { AppError } from './appError';
import { Errors } from './errors';

/** Discriminated outcome for expected domain results without throwing exceptions. */
export type TResult<TValue, TError = string>
  = | { readonly ok: true; readonly value: TValue }
    | { readonly ok: false; readonly error: TError };

/** Safe wire-facing error payload emitted by an external boundary gate. */
export interface IBoundaryErrorPayload {
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly traceId?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

/** Normalized boundary error with both the safe external payload and the internal cause. */
export interface IBoundaryErrorNormalization {
  readonly payload: IBoundaryErrorPayload;
  readonly cause: Error;
  readonly isAppError: boolean;
}

/** Outcome of executing an operation behind `ErrorGate.run`. */
export type TGateOutcome<TValue>
  = | { readonly ok: true; readonly value: TValue }
    | { readonly ok: false; readonly error: IBoundaryErrorPayload; readonly cause: Error };

export interface IErrorGateOptions {
  readonly onError?: (error: Error, payload: IBoundaryErrorPayload) => void;
  readonly fallbackMessage?: string;
}

export interface IJsonErrorResponseOptions extends IErrorGateOptions {
  readonly headers?: Readonly<Record<string, string>>;
  readonly traceId?: string;
}

const DEFAULT_FALLBACK_MESSAGE = 'Internal error';

/**
 * Single boundary translator for converting thrown errors into safe, predictable
 * wire payloads and HTTP responses. Internal `AppError` instances and raw `Error`
 * values never leak their internal messages to external callers.
 */
export class ErrorGate {
  static ok<TValue>(value: TValue): TResult<TValue, never> {
    return { ok: true, value };
  }

  static fail<TError>(error: TError): TResult<never, TError> {
    return { ok: false, error };
  }

  static normalize(caught: unknown, fallbackMessage = DEFAULT_FALLBACK_MESSAGE): IBoundaryErrorNormalization {
    const cause = Errors.toError(caught);

    if (AppError.isAnyAppError(caught)) {
      const status = typeof caught.status === 'number' ? caught.status : 500;
      const isPublic = caught.exposure === 'public';
      const message = isPublic
        ? (caught.publicMessage ?? caught.message)
        : (caught.publicMessage ?? fallbackMessage);
      const payload: IBoundaryErrorPayload = {
        status,
        code: caught.appErrorType,
        message,
        retryable: Boolean(caught.retryable),
        ...(isPublic && caught.details ? { details: caught.details } : {}),
      };

      return { payload, cause, isAppError: true };
    }

    return {
      payload: {
        status: 500,
        code: 'INTERNAL_ERROR',
        message: fallbackMessage,
        retryable: false,
      },
      cause,
      isAppError: false,
    };
  }

  static async run<TValue>(
    operation: () => Promise<TValue> | TValue,
    options?: IErrorGateOptions,
  ): Promise<TGateOutcome<TValue>> {
    try {
      const value = await operation();
      return { ok: true, value };
    } catch (caught) {
      const normalized = ErrorGate.normalize(caught, options?.fallbackMessage);
      options?.onError?.(normalized.cause, normalized.payload);
      return { ok: false, error: normalized.payload, cause: normalized.cause };
    }
  }

  static toJsonResponse(caught: unknown, options?: IJsonErrorResponseOptions): Response {
    const normalized = ErrorGate.normalize(caught, options?.fallbackMessage);
    options?.onError?.(normalized.cause, normalized.payload);

    const body: Record<string, unknown> = {
      error: normalized.payload.code,
      message: normalized.payload.message,
    };
    if (options?.traceId) {
      body.traceId = options.traceId;
    }
    if (normalized.payload.retryable) {
      body.retryable = true;
    }
    if (normalized.payload.details) {
      body.details = normalized.payload.details;
    }

    return new Response(JSON.stringify(body), {
      status: normalized.payload.status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        ...(options?.traceId ? { 'x-mosetta-trace-id': options.traceId } : {}),
        ...options?.headers,
      },
    });
  }
}
