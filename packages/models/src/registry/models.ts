// MODELS asked through the AI SDK, selected by name: gpt-* uses OpenAI Responses directly,
// claude-* uses Anthropic, and names with a slash use OpenRouter. Keys belong to the site
// asking the model. Costs for direct providers are counted here, OpenRouter reports its own.
// Providers load lazily in modelClient.ts, only when a model is asked.

export interface IModelKeys {
  readonly openai?: string | null;
  readonly anthropic?: string | null;
  readonly openrouter?: string | null;
}

export type TProvider = 'anthropic' | 'openrouter' | 'openai';

export function providerOf(model: string): TProvider {
  return model.includes('/') ? 'openrouter' : model.startsWith('gpt-') ? 'openai' : 'anthropic';
}

// Standard processing, dollars per million tokens. https://developers.openai.com/api/docs/pricing
const OPENAI_RATES: Readonly<Record<string, { input: number; output: number; cached: number }>> = {
  'gpt-6-luna': { input: 0.1, output: 0.5, cached: 0.01 },
  'gpt-6.1-terra': { input: 1, output: 5, cached: 0.05 },
  'gpt-6.1-sol': { input: 2, output: 10, cached: 0.1 },
  'gpt-6-astra': { input: 10, output: 50, cached: 1 },
};

/** Standard Responses API usage, including cached input and reasoning within output tokens. */
export function openaiCost(model: string, input: number, output: number, cached = 0): number {
  const rate = OPENAI_RATES[model] ?? OPENAI_RATES['gpt-6-astra'];
  const hit = Math.min(Math.max(0, cached), Math.max(0, input));
  return (Math.max(0, input - hit) * rate.input + hit * rate.cached + Math.max(0, output) * rate.output) / 1_000_000;
}

/** whether the platform holds the key the model is asked with */
export const reachable = (keys: IModelKeys, model: string): boolean => Boolean(keys[providerOf(model)]);

// ---- what Anthropic's models cost, in dollars per million tokens ----

interface IPrice {
  readonly input: number;
  readonly output: number;
  /** a five-minute cache write */
  readonly cacheWrite: number;
  readonly cacheRead: number;
}

interface IRateCard {
  readonly base: IPrice;
  /** a dearer card for a prompt longer than `over` tokens */
  readonly long?: { readonly over: number; readonly price: IPrice };
}

const card = (input: number, output: number, cacheRead: number): IPrice => ({ input, output, cacheWrite: input * 1.25, cacheRead });

const RATES: Readonly<Record<string, IRateCard>> = {
  'claude-fable-5-1': { base: card(10, 50, 0.25) },
  'claude-fable-5': { base: card(10, 50, 1) },
  'claude-opus-5-5': { base: card(4, 20, 0.2) },
  'claude-opus-5': { base: card(5, 25, 0.5) },
  'claude-opus-4-8': { base: card(5, 25, 0.5) },
  'claude-sonnet-5-5': { base: card(2, 10, 0.2) },
  'claude-sonnet-5': { base: card(2, 10, 0.2) },
  'claude-haiku-5-5': { base: card(0.1, 0.5, 0.01), long: { over: 100_000, price: card(0.5, 2.5, 0.05) } },
};

/** a model the list does not know is counted at the dearest card — a budget is never under-counted */
const UNKNOWN: IRateCard = RATES['claude-fable-5-1'];

/** what Anthropic reports a request used — the whole of it, or one model's part of a fallback */
export interface IAnthropicUsage {
  readonly input_tokens?: number | null;
  readonly output_tokens?: number | null;
  readonly cache_creation_input_tokens?: number | null;
  readonly cache_read_input_tokens?: number | null;
  readonly model?: string | null;
  readonly iterations?: readonly IAnthropicUsage[] | null;
}

const n = (value: number | null | undefined): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

/** what one request to Anthropic cost, in dollars — a fallback's parts each at their own model's price */
export function anthropicCost(model: string, usage: IAnthropicUsage): number {
  const parts = usage.iterations?.length ? usage.iterations : [usage];
  return parts.reduce((sum, part) => {
    const rates = RATES[part.model ?? model] ?? UNKNOWN;
    const prompt = n(part.input_tokens) + n(part.cache_creation_input_tokens) + n(part.cache_read_input_tokens);
    const price = rates.long && prompt > rates.long.over ? rates.long.price : rates.base;
    return sum + (n(part.input_tokens) * price.input + n(part.output_tokens) * price.output
      + n(part.cache_creation_input_tokens) * price.cacheWrite + n(part.cache_read_input_tokens) * price.cacheRead) / 1_000_000;
  }, 0);
}
