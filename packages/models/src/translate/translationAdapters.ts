// Provider adapters implementing ITranslator for Workers AI, OpenAI-compatible
// chat completions, and Anthropic Messages APIs.

import { TranslationError } from '../errors';
import { DEFAULT_OPENAI_BASE_URL, ProviderHttp } from '../transport/providerHttp';
import type { IAiBinding } from '../transport/providerHttp';
import { TranslationCodec } from './translationCodec';
import type { ITranslator, TTranslateArgs } from './translationCodec';

export interface IOpenAiTranslatorOptions {
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly fetchImpl?: typeof fetch;
}

export interface IAnthropicTranslatorOptions {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly model?: string;
  readonly fetchImpl?: typeof fetch;
}

export const DEFAULT_TRANSLATION_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
export const DEFAULT_OPENAI_TRANSLATION_MODEL = 'gpt-4o-mini';
export const DEFAULT_ANTHROPIC_TRANSLATION_MODEL = 'claude-3-5-haiku-latest';
export const DEFAULT_OPENROUTER_TRANSLATION_MODEL = 'openai/gpt-4o-mini';

const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com';

/** Translator backed by a Workers AI binding or REST client. */
export class WorkersAiTranslator implements ITranslator {
  constructor(
    private readonly ai: IAiBinding,
    private readonly model = DEFAULT_TRANSLATION_MODEL,
  ) {}

  async translate(...args: TTranslateArgs): Promise<readonly string[]> {
    const [segments, from, to, context] = args;
    if (segments.length === 0) return [];

    const { system, user } = TranslationCodec.buildPrompt({ segments, from, to, context });
    const result = await this.ai.run(this.model, {
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      max_tokens: 4096,
      temperature: 0.2,
    });
    return TranslationCodec.parseAnswer(TranslationCodec.extractText(result), segments.length);
  }
}

/** Translator backed by any OpenAI-compatible `/chat/completions` endpoint. */
export class OpenAiCompatibleTranslator implements ITranslator {
  private readonly baseUrl: string;

  private readonly apiKey?: string;

  private readonly model: string;

  private readonly fetchImpl: typeof fetch;

  constructor(options: IOpenAiTranslatorOptions = {}) {
    this.baseUrl = ProviderHttp.trimTrailingSlash(options.baseUrl ?? DEFAULT_OPENAI_BASE_URL);
    this.apiKey = options.apiKey;
    this.model = options.model ?? DEFAULT_OPENAI_TRANSLATION_MODEL;
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
  }

  async translate(...args: TTranslateArgs): Promise<readonly string[]> {
    const [segments, from, to, context] = args;
    if (segments.length === 0) return [];

    const { system, user } = TranslationCodec.buildPrompt({ segments, from, to, context });
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;

    const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: this.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        max_tokens: 4096,
        temperature: 0.2,
      }),
    });
    if (!res.ok) {
      const detail = await ProviderHttp.readErrorSnippet(res);
      throw TranslationError.providerRefused(this.model, res.status, detail);
    }

    const body = await ProviderHttp.readJsonOrNull(res);
    return TranslationCodec.parseAnswer(TranslationCodec.extractText(body), segments.length);
  }
}

/** Translator backed by the Anthropic Messages API (`/v1/messages`). */
export class AnthropicTranslator implements ITranslator {
  private readonly baseUrl: string;

  private readonly apiKey: string;

  private readonly model: string;

  private readonly fetchImpl: typeof fetch;

  constructor(options: IAnthropicTranslatorOptions) {
    this.baseUrl = ProviderHttp.trimTrailingSlash(options.baseUrl ?? DEFAULT_ANTHROPIC_BASE_URL);
    this.apiKey = options.apiKey;
    this.model = options.model ?? DEFAULT_ANTHROPIC_TRANSLATION_MODEL;
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
  }

  async translate(...args: TTranslateArgs): Promise<readonly string[]> {
    const [segments, from, to, context] = args;
    if (segments.length === 0) return [];

    const { system, user } = TranslationCodec.buildPrompt({ segments, from, to, context });
    const res = await this.fetchImpl(`${this.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: 4096,
        temperature: 0.2,
        system,
        messages: [{ role: 'user', content: user }],
      }),
    });
    if (!res.ok) {
      const detail = await ProviderHttp.readErrorSnippet(res);
      throw TranslationError.providerRefused(this.model, res.status, detail);
    }

    const body = await ProviderHttp.readJsonOrNull(res);
    return TranslationCodec.parseAnswer(TranslationCodec.extractText(body), segments.length);
  }
}
