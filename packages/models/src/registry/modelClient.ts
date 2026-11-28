import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { Errors } from '@mosetta/core';
import type { LanguageModel } from 'ai';
import { ModelConfigError } from '../errors';
import { ModelCatalog } from './models';
import type { IModelKeys } from './models';

// Named AI SDK surface used by the platform so bundles tree-shake the rest.
export { generateText, jsonSchema, streamText, tool } from 'ai';

export interface ILanguageModelRequest {
  readonly keys: IModelKeys;
  readonly model: string;
  readonly fetchImpl?: typeof fetch;
}

/** Lazily constructs AI SDK `LanguageModel` instances routed by model name. */
export class ModelClientFactory {
  static create(request: ILanguageModelRequest): LanguageModel {
    const provider = ModelCatalog.providerOf(request.model);
    const apiKey = request.keys[provider]?.trim();
    if (!apiKey) {
      throw ModelConfigError.missingApiKey(provider, request.model);
    }

    const transport = request.fetchImpl ? { fetch: request.fetchImpl } : {};
    switch (provider) {
      case 'anthropic':
        return createAnthropic({ apiKey, ...transport })(request.model);
      case 'openai':
        return createOpenAI({ apiKey, ...transport }).responses(request.model);
      case 'openrouter':
        return createOpenRouter({
          apiKey,
          compatibility: 'strict',
          headers: { 'x-title': 'mosetta workbench' },
          ...transport,
        })(request.model, { usage: { include: true } });
      default:
        return Errors.assertNever(provider, 'ModelClientFactory.create');
    }
  }
}

/** @deprecated Use `ModelClientFactory.create` instead. */
export function languageModelOf(
  keys: IModelKeys,
  model: string,
  fetchImpl?: typeof fetch,
): LanguageModel {
  return ModelClientFactory.create({ keys, model, fetchImpl });
}
