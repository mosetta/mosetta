import { describe, expect, it } from 'vitest';
import { AppError } from '@mosetta/core';
import { ErrorGate } from '@mosetta/core/internal';
import {
  ModelCatalog,
  ModelConfigError,
  ModelProviderError,
  ModelsError,
  TranscriptionError,
  TranslationError,
  WorkersAiRestClient,
} from '../src/models';
import { ModelClientFactory } from '../src/client';

describe('ModelsError hierarchy and ErrorGate normalization', () => {
  it('constructs domain subclasses extending ModelsError and AppError', () => {
    const config = ModelConfigError.missingApiKey('openai', 'gpt-6-luna');
    expect(config).toBeInstanceOf(ModelsError);
    expect(config).toBeInstanceOf(AppError);
    expect(AppError.isAppError<ModelConfigError>(config, 'MODEL_CONFIG_ERROR')).toBe(true);
    expect(config.provider).toBe('openai');
    expect(config.model).toBe('gpt-6-luna');
    expect(config.status).toBe(503);
    expect(config.exposure).toBe('internal');
    expect(ErrorGate.normalize(config).payload).toEqual({
      status: 503,
      code: 'MODEL_CONFIG_ERROR',
      message: 'AI model provider is not configured',
      retryable: false,
    });

    const provider429 = ModelProviderError.workersAiRefused('@cf/x/y', 429, 'rate limit');
    expect(provider429).toBeInstanceOf(ModelsError);
    expect(provider429.httpStatus).toBe(429);
    expect(provider429.retryable).toBe(true);
    expect(provider429.status).toBe(502);

    const provider400 = ModelProviderError.workersAiRefused('@cf/x/y', 400, 'bad input');
    expect(provider400.retryable).toBe(false);
    expect(provider400.status).toBe(500);

    const transRefused = TranslationError.providerRefused('gpt-4o-mini', 503, 'unavailable');
    expect(transRefused).toBeInstanceOf(ModelsError);
    expect(transRefused.code).toBe('TRANSLATION_PROVIDER_REFUSED');
    expect(transRefused.retryable).toBe(true);
    expect(transRefused.status).toBe(502);

    const tooLarge = TranscriptionError.recordingTooLarge(9_000_000, 8 * 1024 * 1024);
    expect(tooLarge).toBeInstanceOf(ModelsError);
    expect(tooLarge.code).toBe('TRANSCRIPTION_TOO_LARGE');
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.exposure).toBe('public');
    expect(ErrorGate.normalize(tooLarge).payload).toEqual({
      status: 413,
      code: 'TRANSCRIPTION_TOO_LARGE',
      message: `Recording exceeds maximum allowed size of ${8 * 1024 * 1024} bytes`,
      retryable: false,
      details: {},
    });
  });
});

describe('ModelCatalog', () => {
  it('routes models across OpenAI, Anthropic, and OpenRouter and validates key reachability', () => {
    expect(ModelCatalog.providerOf('gpt-6.1-sol')).toBe('openai');
    expect(ModelCatalog.providerOf('claude-opus-5-5')).toBe('anthropic');
    expect(ModelCatalog.providerOf('anthropic/claude-sonnet-5.5')).toBe('openrouter');
    expect(ModelCatalog.providerOf('openai/gpt-6-luna')).toBe('openrouter');

    expect(ModelCatalog.reachable({ openai: 'sk-live' }, 'gpt-6-luna')).toBe(true);
    expect(ModelCatalog.reachable({ openai: '   ' }, 'gpt-6-luna')).toBe(false);
    expect(ModelCatalog.reachable({ openai: null }, 'gpt-6-luna')).toBe(false);
    expect(ModelCatalog.reachable({ openrouter: 'sk-or' }, 'google/gemini-2.5-pro')).toBe(true);
  });

  it('calculates OpenAI costs with clamping and unknown-model ceiling fallback', () => {
    expect(ModelCatalog.openaiCost({ model: 'gpt-6.1-terra', input: 1_000_000, output: 1_000_000, cached: 500_000 }))
      .toBeCloseTo((500_000 * 1 + 500_000 * 0.05 + 1_000_000 * 5) / 1_000_000, 9);
    // Cached tokens cannot exceed total input tokens; negative values clamp to 0.
    expect(ModelCatalog.openaiCost({ model: 'gpt-6-luna', input: 100, output: -50, cached: 500 }))
      .toBeCloseTo((100 * 0.01) / 1_000_000, 12);
    // Unknown OpenAI models default to the most expensive card (gpt-6-astra).
    expect(ModelCatalog.openaiCost({ model: 'gpt-future-99', input: 1_000_000, output: 1_000_000 }))
      .toBeCloseTo(60, 6);
    expect(ModelCatalog.openaiCost({ model: 'gpt-6-luna', input: Number.NaN, output: Number.POSITIVE_INFINITY }))
      .toBe(0);
  });

  it('calculates Anthropic costs for base, long-prompt, fallback iterations, and unknown models', () => {
    expect(ModelCatalog.anthropicCost('claude-haiku-5-5', {
      input_tokens: 50_000,
      output_tokens: 1_000,
      cache_creation_input_tokens: 10_000,
      cache_read_input_tokens: 20_000,
    })).toBeCloseTo((50_000 * 0.1 + 1_000 * 0.5 + 10_000 * 0.125 + 20_000 * 0.01) / 1_000_000, 12);

    // Crossing the 100,000 prompt-token threshold switches Haiku to its long rate card.
    expect(ModelCatalog.anthropicCost('claude-haiku-5-5', {
      input_tokens: 80_000,
      cache_read_input_tokens: 30_000,
      output_tokens: 2_000,
    })).toBeCloseTo((80_000 * 0.5 + 30_000 * 0.05 + 2_000 * 2.5) / 1_000_000, 12);

    // Fallback iterations price each step using its own model card (falling back to parent model when omitted).
    expect(ModelCatalog.anthropicCost('claude-opus-5-5', {
      iterations: [
        { model: 'claude-sonnet-5-5', input_tokens: 1_000_000, output_tokens: 0 },
        { input_tokens: 1_000_000, output_tokens: 0 },
      ],
    })).toBeCloseTo(2 + 4, 9);

    // Unknown model uses the dearest card (claude-fable-5-1: $10 input / $50 output).
    expect(ModelCatalog.anthropicCost('claude-unknown', {
      input_tokens: 1_000_000,
      output_tokens: null,
    })).toBeCloseTo(10, 9);
  });
});

describe('ModelClientFactory', () => {
  it('constructs Anthropic, OpenAI Responses, and OpenRouter LanguageModel instances', () => {
    const customFetch: typeof fetch = () => Promise.resolve(new Response('{}'));

    const anthropic = ModelClientFactory.create({
      keys: { anthropic: 'sk-ant' },
      model: 'claude-sonnet-5-5',
      fetchImpl: customFetch,
    });
    expect(anthropic).toMatchObject({ modelId: 'claude-sonnet-5-5' });

    const openai = ModelClientFactory.create({
      keys: { openai: 'sk-openai' },
      model: 'gpt-6-luna',
      fetchImpl: customFetch,
    });
    expect(openai).toMatchObject({ modelId: 'gpt-6-luna' });

    const openrouter = ModelClientFactory.create({
      keys: { openrouter: 'sk-or' },
      model: 'anthropic/claude-haiku-5.5',
      fetchImpl: customFetch,
    });
    expect(openrouter).toMatchObject({ modelId: 'anthropic/claude-haiku-5.5' });
  });

  it('throws ModelConfigError when the required provider key is missing or whitespace', () => {
    try {
      ModelClientFactory.create({ keys: { openai: '   ' }, model: 'gpt-6-luna' });
      expect.unreachable('should throw ModelConfigError');
    } catch (caught) {
      expect(caught).toBeInstanceOf(ModelConfigError);
      expect(AppError.isAppError<ModelConfigError>(caught, 'MODEL_CONFIG_ERROR')).toBe(true);
      expect((caught as ModelConfigError).message).toBe('the platform holds no openai key for gpt-6-luna');
      expect((caught as ModelConfigError).provider).toBe('openai');
      expect((caught as ModelConfigError).model).toBe('gpt-6-luna');
    }

    expect(() => ModelClientFactory.create({ keys: {}, model: 'claude-sonnet-5' })).toThrow(ModelConfigError);
    expect(() => ModelClientFactory.create({ keys: { openai: 'sk-1' }, model: 'openai/gpt-6-luna' })).toThrow('no openrouter key');
  });
});

describe('WorkersAiRestClient', () => {
  it('throws ModelProviderError on HTTP failure, success:false envelope, or invalid JSON', async () => {
    const badStatus = new WorkersAiRestClient({
      accountId: 'acc/1',
      token: 'tok',
      fetchImpl: (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        expect(url).toBe('https://api.cloudflare.com/client/v4/accounts/acc%2F1/ai/run/@cf/test/model');
        return Promise.resolve(Response.json({
          success: false,
          errors: [{ message: 'first error' }, { message: 'second error' }],
        }, { status: 503 }));
      },
    });
    await expect(badStatus.run('@cf/test/model', {})).rejects.toMatchObject({
      appErrorType: 'MODEL_PROVIDER_ERROR',
      httpStatus: 503,
      retryable: true,
      message: 'Workers AI refused @cf/test/model: 503 first error; second error',
    });

    const nonJson = new WorkersAiRestClient({
      accountId: 'acc',
      token: 'tok',
      fetchImpl: () => Promise.resolve(new Response('gateway html', { status: 502 })),
    });
    await expect(nonJson.run('@cf/test/model', {})).rejects.toMatchObject({
      appErrorType: 'MODEL_PROVIDER_ERROR',
      httpStatus: 502,
      retryable: true,
      message: 'Workers AI refused @cf/test/model: 502',
    });

    const falseSuccess = new WorkersAiRestClient({
      accountId: 'acc',
      token: 'tok',
      fetchImpl: () => Promise.resolve(Response.json({ success: false, errors: [{ message: 'quota' }] })),
    });
    await expect(falseSuccess.run('@cf/test/model', {})).rejects.toBeInstanceOf(ModelProviderError);
  });
});
