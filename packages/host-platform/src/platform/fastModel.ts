import { ModelCatalog } from '@mosetta/models';
import type { IModelKeys } from '@mosetta/models';

const DEFAULT_FAST_OPENAI = 'gpt-6-luna';
const DEFAULT_FAST_ANTHROPIC = 'claude-haiku-5-5';
const DEFAULT_FAST_OPENROUTER = 'anthropic/claude-haiku-5.5';

/** Pick the fast model for cabinet flows: explicit override first, then OpenAI, Anthropic, OpenRouter. */
export function defaultFastModelOf(keys: IModelKeys, named?: string | null): { readonly keys: IModelKeys; readonly model: string } | null {
  const clean: IModelKeys = {
    openai: keys.openai?.trim() || null,
    anthropic: keys.anthropic?.trim() || null,
    openrouter: keys.openrouter?.trim() || null,
  };
  const explicit = named?.trim();
  if (explicit) return clean[ModelCatalog.providerOf(explicit)] ? { keys: clean, model: explicit } : null;
  const model = clean.openai
    ? DEFAULT_FAST_OPENAI
    : clean.anthropic
      ? DEFAULT_FAST_ANTHROPIC
      : clean.openrouter
        ? DEFAULT_FAST_OPENROUTER
        : null;
  return model ? { keys: clean, model } : null;
}
