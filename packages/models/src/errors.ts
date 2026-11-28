import { AppError } from '@mosetta/core';
import type { IAppErrorOptions, TAppErrorExposure } from '@mosetta/core';

/** Base domain error for all `@mosetta/models` failures. */
export abstract class ModelsError extends AppError {
  protected constructor(options: IAppErrorOptions) {
    super(options);
  }
}

export interface IModelConfigErrorOptions {
  readonly provider?: string;
  readonly model?: string;
  readonly status?: number;
  readonly exposure?: TAppErrorExposure;
  readonly publicMessage?: string;
  readonly parentError?: Error;
}

/** Raised when model configuration or provider credentials are missing or invalid. */
export class ModelConfigError extends ModelsError {
  readonly provider?: string;

  readonly model?: string;

  constructor(message: string, options: IModelConfigErrorOptions = {}) {
    const details: Record<string, unknown> = {};
    if (options.provider !== undefined) details.provider = options.provider;
    if (options.model !== undefined) details.model = options.model;

    super({
      appErrorType: 'MODEL_CONFIG_ERROR',
      message,
      status: options.status ?? 500,
      exposure: options.exposure ?? 'internal',
      publicMessage: options.publicMessage,
      ...(Object.keys(details).length > 0 ? { details } : {}),
      parentError: options.parentError,
    });
    this.provider = options.provider;
    this.model = options.model;
  }

  static missingApiKey(provider: string, model: string): ModelConfigError {
    return new ModelConfigError(`the platform holds no ${provider} key for ${model}`, {
      provider,
      model,
      status: 503,
      exposure: 'internal',
      publicMessage: 'AI model provider is not configured',
    });
  }
}

export interface IModelProviderErrorOptions {
  readonly provider: string;
  readonly model: string;
  readonly httpStatus?: number;
  readonly retryable?: boolean;
  readonly publicMessage?: string;
  readonly parentError?: Error;
}

/** Raised when an upstream AI provider rejects a request or fails at the transport layer. */
export class ModelProviderError extends ModelsError {
  readonly provider: string;

  readonly model: string;

  readonly httpStatus?: number;

  constructor(message: string, options: IModelProviderErrorOptions) {
    const status = options.httpStatus;
    const retryable = options.retryable ?? (status === 429 || (typeof status === 'number' && status >= 500));

    super({
      appErrorType: 'MODEL_PROVIDER_ERROR',
      message,
      status: retryable ? 502 : 500,
      exposure: 'internal',
      publicMessage: options.publicMessage ?? 'Upstream AI provider request failed',
      retryable,
      details: {
        provider: options.provider,
        model: options.model,
        ...(status !== undefined ? { httpStatus: status } : {}),
      },
      parentError: options.parentError,
    });
    this.provider = options.provider;
    this.model = options.model;
    this.httpStatus = status;
  }

  static workersAiRefused(model: string, httpStatus: number, detail = ''): ModelProviderError {
    const suffix = detail ? ` ${detail.slice(0, 300)}` : '';
    return new ModelProviderError(`Workers AI refused ${model}: ${httpStatus}${suffix}`, {
      provider: 'cloudflare-workers-ai',
      model,
      httpStatus,
    });
  }
}

export type TTranslationErrorCode
  = | 'TRANSLATION_PROVIDER_REFUSED'
    | 'TRANSLATION_EMPTY_RESPONSE'
    | 'TRANSLATION_INVALID_RESPONSE';

export interface ITranslationErrorOptions {
  readonly code: TTranslationErrorCode;
  readonly model?: string;
  readonly httpStatus?: number;
  readonly retryable?: boolean;
  readonly parentError?: Error;
}

/** Raised when a translation provider refuses a request or returns an unusable answer. */
export class TranslationError extends ModelsError {
  readonly code: TTranslationErrorCode;

  readonly model?: string;

  readonly httpStatus?: number;

  constructor(message: string, options: ITranslationErrorOptions) {
    const status = options.httpStatus;
    const retryable = options.retryable ?? (status === 429 || (typeof status === 'number' && status >= 500));

    super({
      appErrorType: options.code,
      message,
      status: retryable ? 502 : 500,
      exposure: 'internal',
      publicMessage: 'Translation failed',
      retryable,
      details: {
        ...(options.model !== undefined ? { model: options.model } : {}),
        ...(status !== undefined ? { httpStatus: status } : {}),
      },
      parentError: options.parentError,
    });
    this.code = options.code;
    this.model = options.model;
    this.httpStatus = status;
  }

  static providerRefused(model: string, httpStatus: number, detail = ''): TranslationError {
    const suffix = detail ? `: ${detail}` : '';
    return new TranslationError(`translator: ${model} refused (${httpStatus})${suffix}`, {
      code: 'TRANSLATION_PROVIDER_REFUSED',
      model,
      httpStatus,
    });
  }

  static emptyResponse(glimpse: string): TranslationError {
    return new TranslationError(`translator: the model answered without text (${glimpse})`, {
      code: 'TRANSLATION_EMPTY_RESPONSE',
    });
  }

  static noJsonArray(raw: string): TranslationError {
    return new TranslationError(`translator: no JSON array in the answer (${raw.slice(0, 160)})`, {
      code: 'TRANSLATION_INVALID_RESPONSE',
    });
  }

  static invalidJson(raw: string, parentError?: Error): TranslationError {
    return new TranslationError(`translator: invalid JSON array in the answer (${raw.slice(0, 160)})`, {
      code: 'TRANSLATION_INVALID_RESPONSE',
      parentError,
    });
  }

  static unexpectedCount(expected: number, raw: string): TranslationError {
    return new TranslationError(`translator: expected ${expected} strings (${raw.slice(0, 160)})`, {
      code: 'TRANSLATION_INVALID_RESPONSE',
    });
  }
}

export type TTranscriptionErrorCode
  = | 'TRANSCRIPTION_PROVIDER_REFUSED'
    | 'TRANSCRIPTION_INVALID_RESPONSE'
    | 'TRANSCRIPTION_TOO_LARGE';

export interface ITranscriptionErrorOptions {
  readonly code: TTranscriptionErrorCode;
  readonly model?: string;
  readonly httpStatus?: number;
  readonly status?: number;
  readonly exposure?: TAppErrorExposure;
  readonly publicMessage?: string;
  readonly retryable?: boolean;
  readonly parentError?: Error;
}

/** Raised when speech-to-text transcription fails or rejects an audio payload. */
export class TranscriptionError extends ModelsError {
  readonly code: TTranscriptionErrorCode;

  readonly model?: string;

  readonly httpStatus?: number;

  constructor(message: string, options: ITranscriptionErrorOptions) {
    const httpStatus = options.httpStatus;
    const retryable = options.retryable ?? (httpStatus === 429 || (typeof httpStatus === 'number' && httpStatus >= 500));

    super({
      appErrorType: options.code,
      message,
      status: options.status ?? (retryable ? 502 : 500),
      exposure: options.exposure ?? 'internal',
      publicMessage: options.publicMessage ?? 'Audio transcription failed',
      retryable,
      details: {
        ...(options.model !== undefined ? { model: options.model } : {}),
        ...(httpStatus !== undefined ? { httpStatus } : {}),
      },
      parentError: options.parentError,
    });
    this.code = options.code;
    this.model = options.model;
    this.httpStatus = httpStatus;
  }

  static providerRefused(model: string, httpStatus: number, detail = ''): TranscriptionError {
    const suffix = detail ? ` ${detail}` : '';
    return new TranscriptionError(`OpenAI transcription refused ${model}: ${httpStatus}${suffix}`, {
      code: 'TRANSCRIPTION_PROVIDER_REFUSED',
      model,
      httpStatus,
    });
  }

  static invalidJson(model: string, parentError?: Error): TranscriptionError {
    return new TranscriptionError(`OpenAI transcription returned invalid JSON for ${model}`, {
      code: 'TRANSCRIPTION_INVALID_RESPONSE',
      model,
      parentError,
    });
  }

  static recordingTooLarge(size: number, limit: number): TranscriptionError {
    return new TranscriptionError(`recording exceeds maximum size of ${limit} bytes (${size} bytes)`, {
      code: 'TRANSCRIPTION_TOO_LARGE',
      status: 413,
      exposure: 'public',
      publicMessage: `Recording exceeds maximum allowed size of ${limit} bytes`,
      retryable: false,
    });
  }
}
