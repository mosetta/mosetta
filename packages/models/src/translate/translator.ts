// Coordinator, chunking wrapper, and settings resolver for provider-neutral translation.

import { ModelConfigError } from '../errors';
import {
  DEFAULT_OPENAI_BASE_URL,
  ProviderHttp,
  WorkersAiRestClient,
} from '../transport/providerHttp';
import type { IAiBinding, TSettingReader } from '../transport/providerHttp';
import {
  AnthropicTranslator,
  DEFAULT_ANTHROPIC_TRANSLATION_MODEL,
  DEFAULT_OPENAI_TRANSLATION_MODEL,
  DEFAULT_OPENROUTER_TRANSLATION_MODEL,
  DEFAULT_TRANSLATION_MODEL,
  OpenAiCompatibleTranslator,
  WorkersAiTranslator,
} from './translationAdapters';
import type {
  IAnthropicTranslatorOptions,
  IOpenAiTranslatorOptions,
} from './translationAdapters';
import type {
  ITranslateContext,
  ITranslateSegment,
  ITranslationPrompt,
  ITranslationRequest,
  ITranslator,
  TTranslateArgs,
} from './translationCodec';

export {
  TranslationCodec,
  buildTranslationPrompt,
  parseTranslationAnswer,
  textOfTranslationAnswer,
} from './translationCodec';
export {
  AnthropicTranslator,
  DEFAULT_ANTHROPIC_TRANSLATION_MODEL,
  DEFAULT_OPENAI_TRANSLATION_MODEL,
  DEFAULT_OPENROUTER_TRANSLATION_MODEL,
  DEFAULT_TRANSLATION_MODEL,
  OpenAiCompatibleTranslator,
  WorkersAiTranslator,
} from './translationAdapters';
export type {
  IAnthropicTranslatorOptions,
  IOpenAiTranslatorOptions,
  ITranslateContext,
  ITranslateSegment,
  ITranslationPrompt,
  ITranslationRequest,
  ITranslator,
  TSettingReader,
  TTranslateArgs,
};

export interface IContentTranslatorOptions {
  readonly maxSegments?: number;
  readonly maxChars?: number;
}

const DEFAULT_OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

function assertPositiveLimit(value: number | undefined, name: string): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 1)) {
    throw new ModelConfigError(`translator: ${name} must be a positive integer`, { status: 400 });
  }
}

function chunkSegments(
  segments: readonly ITranslateSegment[],
  options: IContentTranslatorOptions,
): readonly (readonly ITranslateSegment[])[] {
  const maxSegments = options.maxSegments ?? Number.POSITIVE_INFINITY;
  const maxChars = options.maxChars ?? Number.POSITIVE_INFINITY;
  const chunks: ITranslateSegment[][] = [];
  let current: ITranslateSegment[] = [];
  let currentChars = 0;

  for (const segment of segments) {
    const segChars = segment.text.length;
    const exceedsCount = current.length >= maxSegments;
    const exceedsChars = current.length > 0 && currentChars + segChars > maxChars;
    if (exceedsCount || exceedsChars) {
      chunks.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(segment);
    currentChars += segChars;
  }

  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** Coordinator and factory for content translation, with optional deterministic chunking. */
export class ContentTranslator implements ITranslator {
  private readonly backend: ITranslator;

  private readonly options: IContentTranslatorOptions;

  constructor(backend: ITranslator, options: IContentTranslatorOptions = {}) {
    assertPositiveLimit(options.maxSegments, 'maxSegments');
    assertPositiveLimit(options.maxChars, 'maxChars');
    this.backend = backend;
    this.options = options;
  }

  async translate(...args: TTranslateArgs): Promise<readonly string[]> {
    const [segments, from, to, context] = args;
    return this.translateRequest({ segments, from, to, context });
  }

  async translateRequest(request: ITranslationRequest): Promise<readonly string[]> {
    if (request.segments.length === 0) return [];
    const chunks = chunkSegments(request.segments, this.options);
    const out: string[] = [];
    for (const chunk of chunks) {
      const translated = await this.backend.translate(chunk, request.from, request.to, request.context);
      out.push(...translated);
    }
    return out;
  }

  static workersAi(ai: IAiBinding, model = DEFAULT_TRANSLATION_MODEL): ITranslator {
    return new WorkersAiTranslator(ai, model);
  }

  static openAiCompatible(options: IOpenAiTranslatorOptions = {}): ITranslator {
    return new OpenAiCompatibleTranslator(options);
  }

  static anthropic(options: IAnthropicTranslatorOptions): ITranslator {
    return new AnthropicTranslator(options);
  }

  /**
   * Resolve an `ITranslator` from settings in deterministic priority order:
   * 1. `TRANSLATION_API_URL` (+ optional `TRANSLATION_API_KEY`, `TRANSLATION_MODEL`)
   * 2. `OPENAI_API_KEY` (+ optional `TRANSLATION_MODEL`)
   * 3. `ANTHROPIC_API_KEY` (+ optional `TRANSLATION_MODEL`, `ANTHROPIC_BASE_URL`)
   * 4. `OPENROUTER_API_KEY` (+ optional `TRANSLATION_MODEL`)
   * 5. `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` (+ optional `TRANSLATION_MODEL`)
   * 6. `null` when no translation provider is configured.
   */
  static async fromSettings(
    setting: TSettingReader,
    fetchImpl?: typeof fetch,
  ): Promise<ITranslator | null> {
    const custom = await ContentTranslator.resolveCustom(setting, fetchImpl);
    if (custom) return custom;

    const openaiKey = await ProviderHttp.readSetting(setting, 'OPENAI_API_KEY');
    if (openaiKey) {
      const model = await ProviderHttp.readSetting(setting, 'TRANSLATION_MODEL');
      return ContentTranslator.openAiCompatible({
        baseUrl: DEFAULT_OPENAI_BASE_URL,
        apiKey: openaiKey,
        model: model ?? DEFAULT_OPENAI_TRANSLATION_MODEL,
        ...(fetchImpl ? { fetchImpl } : {}),
      });
    }

    const anthropic = await ContentTranslator.resolveAnthropic(setting, fetchImpl);
    if (anthropic) return anthropic;

    const openrouterKey = await ProviderHttp.readSetting(setting, 'OPENROUTER_API_KEY');
    if (openrouterKey) {
      const model = await ProviderHttp.readSetting(setting, 'TRANSLATION_MODEL');
      return ContentTranslator.openAiCompatible({
        baseUrl: DEFAULT_OPENROUTER_BASE_URL,
        apiKey: openrouterKey,
        model: model ?? DEFAULT_OPENROUTER_TRANSLATION_MODEL,
        ...(fetchImpl ? { fetchImpl } : {}),
      });
    }

    return ContentTranslator.resolveCloudflare(setting, fetchImpl);
  }

  private static async resolveCustom(
    setting: TSettingReader,
    fetchImpl?: typeof fetch,
  ): Promise<ITranslator | null> {
    const customUrl = await ProviderHttp.readSetting(setting, 'TRANSLATION_API_URL');
    if (!customUrl) return null;
    const [apiKey, model] = await Promise.all([
      ProviderHttp.readSetting(setting, 'TRANSLATION_API_KEY'),
      ProviderHttp.readSetting(setting, 'TRANSLATION_MODEL'),
    ]);
    return ContentTranslator.openAiCompatible({
      baseUrl: customUrl,
      ...(apiKey ? { apiKey } : {}),
      ...(model ? { model } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
    });
  }

  private static async resolveAnthropic(
    setting: TSettingReader,
    fetchImpl?: typeof fetch,
  ): Promise<ITranslator | null> {
    const anthropicKey = await ProviderHttp.readSetting(setting, 'ANTHROPIC_API_KEY');
    if (!anthropicKey) return null;
    const [model, baseUrl] = await Promise.all([
      ProviderHttp.readSetting(setting, 'TRANSLATION_MODEL'),
      ProviderHttp.readSetting(setting, 'ANTHROPIC_BASE_URL'),
    ]);
    return ContentTranslator.anthropic({
      apiKey: anthropicKey,
      ...(baseUrl ? { baseUrl } : {}),
      model: model ?? DEFAULT_ANTHROPIC_TRANSLATION_MODEL,
      ...(fetchImpl ? { fetchImpl } : {}),
    });
  }

  private static async resolveCloudflare(
    setting: TSettingReader,
    fetchImpl?: typeof fetch,
  ): Promise<ITranslator | null> {
    const [cfToken, cfAccountId] = await Promise.all([
      ProviderHttp.readSetting(setting, 'CLOUDFLARE_API_TOKEN'),
      ProviderHttp.readSetting(setting, 'CLOUDFLARE_ACCOUNT_ID'),
    ]);
    if (!cfToken || !cfAccountId) return null;
    const model = await ProviderHttp.readSetting(setting, 'TRANSLATION_MODEL');
    return ContentTranslator.workersAi(
      new WorkersAiRestClient({ accountId: cfAccountId, token: cfToken, ...(fetchImpl ? { fetchImpl } : {}) }),
      model ?? DEFAULT_TRANSLATION_MODEL,
    );
  }
}

/** @deprecated Use `ContentTranslator.openAiCompatible` instead. */
export function openAiCompatibleTranslator(options: IOpenAiTranslatorOptions = {}): ITranslator {
  return ContentTranslator.openAiCompatible(options);
}

/** @deprecated Use `ContentTranslator.anthropic` instead. */
export function anthropicTranslator(options: IAnthropicTranslatorOptions): ITranslator {
  return ContentTranslator.anthropic(options);
}

/** @deprecated Use `ContentTranslator.fromSettings` instead. */
export async function translatorOfSettings(
  setting: TSettingReader,
  fetchImpl?: typeof fetch,
): Promise<ITranslator | null> {
  return ContentTranslator.fromSettings(setting, fetchImpl);
}
