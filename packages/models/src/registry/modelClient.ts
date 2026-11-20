import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import type { LanguageModel } from 'ai';
import { providerOf } from './models';
import type { IModelKeys } from './models';

// what of the SDK the platform uses, named — so a bundle keeps these and leaves the rest of it out
export { generateText, jsonSchema, streamText, tool } from 'ai';

// The AI SDK's providers, by the model's name (models.ts) — imported only by the code that asks a
// model, and that only when it does (import()): starting them up is the SDK's cost, not every page's.

/** the model, ready to be asked — refused when the platform holds no key for its provider */
export function languageModelOf(keys: IModelKeys, model: string, fetchImpl?: typeof fetch): LanguageModel {
  const provider = providerOf(model);
  const apiKey = keys[provider];
  if (!apiKey) throw new Error(`the platform holds no ${provider} key for ${model}`);
  const transport = fetchImpl ? { fetch: fetchImpl } : {};
  if (provider === 'anthropic') return createAnthropic({ apiKey, ...transport })(model);
  if (provider === 'openai') return createOpenAI({ apiKey, ...transport }).responses(model);
  return createOpenRouter({ apiKey, compatibility: 'strict', headers: { 'x-title': 'mosetta workbench' }, ...transport })(model, { usage: { include: true } });
}
