// Models asked through the AI SDK, selected by name: gpt-* uses OpenAI Responses directly,
// claude-* uses Anthropic, and names with a slash use OpenRouter. Keys belong to the site
// asking the model. Costs for direct providers are counted here; OpenRouter reports its own.
// Providers load lazily in modelClient.ts, only when a model is asked.

export interface IModelKeys {
  readonly openai?: string | null;
  readonly anthropic?: string | null;
  readonly openrouter?: string | null;
}

export type TProvider = 'anthropic' | 'openrouter' | 'openai';

export interface IOpenAiUsage {
  readonly model: string;
  readonly input: number;
  readonly output: number;
  readonly cached?: number;
}

export type TOpenAiCostArgs = readonly [
  model: string,
  input: number,
  output: number,
  cached?: number,
];

/** What Anthropic reports a request used — the whole of it, or one model's part of a fallback. */
export interface IAnthropicUsage {
  readonly input_tokens?: number | null;
  readonly output_tokens?: number | null;
  readonly cache_creation_input_tokens?: number | null;
  readonly cache_read_input_tokens?: number | null;
  readonly model?: string | null;
  readonly iterations?: readonly IAnthropicUsage[] | null;
}

interface IOpenAiPrice {
  readonly input: number;
  readonly output: number;
  readonly cached: number;
}

interface IAnthropicPrice {
  readonly input: number;
  readonly output: number;
  /** Five-minute cache write rate in dollars per million tokens. */
  readonly cacheWrite: number;
  readonly cacheRead: number;
}

interface IAnthropicRateCard {
  readonly base: IAnthropicPrice;
  /** Higher rate card for prompts longer than `over` tokens. */
  readonly long?: { readonly over: number; readonly price: IAnthropicPrice };
}

// Standard processing, dollars per million tokens.
const OPENAI_RATES: Readonly<Record<string, IOpenAiPrice>> = {
  'gpt-6-luna': { input: 0.1, output: 0.5, cached: 0.01 },
  'gpt-6.1-terra': { input: 1, output: 5, cached: 0.05 },
  'gpt-6.1-sol': { input: 2, output: 10, cached: 0.1 },
  'gpt-6-astra': { input: 10, output: 50, cached: 1 },
};

const DEFAULT_OPENAI_RATE: IOpenAiPrice = OPENAI_RATES['gpt-6-astra'];

function buildAnthropicPrice(input: number, output: number, cacheRead: number): IAnthropicPrice {
  return { input, output, cacheWrite: input * 1.25, cacheRead };
}

const ANTHROPIC_RATES: Readonly<Record<string, IAnthropicRateCard>> = {
  'claude-fable-5-1': { base: buildAnthropicPrice(10, 50, 0.25) },
  'claude-fable-5': { base: buildAnthropicPrice(10, 50, 1) },
  'claude-opus-5-5': { base: buildAnthropicPrice(4, 20, 0.2) },
  'claude-opus-5': { base: buildAnthropicPrice(5, 25, 0.5) },
  'claude-opus-4-8': { base: buildAnthropicPrice(5, 25, 0.5) },
  'claude-sonnet-5-5': { base: buildAnthropicPrice(2, 10, 0.2) },
  'claude-sonnet-5': { base: buildAnthropicPrice(2, 10, 0.2) },
  'claude-haiku-5-5': {
    base: buildAnthropicPrice(0.1, 0.5, 0.01),
    long: { over: 100_000, price: buildAnthropicPrice(0.5, 2.5, 0.05) },
  },
};

/** Unknown models are priced at the dearest card so budgets are never under-counted. */
const DEFAULT_ANTHROPIC_RATE: IAnthropicRateCard = ANTHROPIC_RATES['claude-fable-5-1'];

function finiteTokens(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Provider routing, credential reachability, and direct-provider cost calculation. */
export class ModelCatalog {
  static providerOf(model: string): TProvider {
    if (model.includes('/')) return 'openrouter';
    if (model.startsWith('gpt-')) return 'openai';
    return 'anthropic';
  }

  /** Whether the supplied keys contain a non-empty credential for the model's provider. */
  static reachable(keys: IModelKeys, model: string): boolean {
    const key = keys[ModelCatalog.providerOf(model)];
    return typeof key === 'string' && key.trim().length > 0;
  }

  /** Standard OpenAI Responses API cost in dollars, including cached input and output tokens. */
  static openaiCost(usage: IOpenAiUsage): number {
    const rate = OPENAI_RATES[usage.model] ?? DEFAULT_OPENAI_RATE;
    const input = Math.max(0, finiteTokens(usage.input));
    const output = Math.max(0, finiteTokens(usage.output));
    const cached = Math.min(Math.max(0, finiteTokens(usage.cached)), input);
    const uncached = Math.max(0, input - cached);
    return (uncached * rate.input + cached * rate.cached + output * rate.output) / 1_000_000;
  }

  /** Anthropic request cost in dollars — each fallback iteration priced at its own model card. */
  static anthropicCost(model: string, usage: IAnthropicUsage): number {
    const parts = usage.iterations?.length ? usage.iterations : [usage];
    return parts.reduce((sum, part) => sum + ModelCatalog.anthropicPartCost(part.model ?? model, part), 0);
  }

  private static anthropicPartCost(model: string, part: IAnthropicUsage): number {
    const card = ANTHROPIC_RATES[model] ?? DEFAULT_ANTHROPIC_RATE;
    const input = finiteTokens(part.input_tokens);
    const output = finiteTokens(part.output_tokens);
    const cacheWrite = finiteTokens(part.cache_creation_input_tokens);
    const cacheRead = finiteTokens(part.cache_read_input_tokens);
    const prompt = input + cacheWrite + cacheRead;
    const price = card.long && prompt > card.long.over ? card.long.price : card.base;
    return (
      input * price.input
      + output * price.output
      + cacheWrite * price.cacheWrite
      + cacheRead * price.cacheRead
    ) / 1_000_000;
  }
}

/** @deprecated Use `ModelCatalog.providerOf` instead. */
export function providerOf(model: string): TProvider {
  return ModelCatalog.providerOf(model);
}

/** @deprecated Use `ModelCatalog.reachable` instead. */
export function reachable(keys: IModelKeys, model: string): boolean {
  return ModelCatalog.reachable(keys, model);
}

/** @deprecated Use `ModelCatalog.openaiCost` instead. */
export function openaiCost(...args: TOpenAiCostArgs): number {
  const [model, input, output, cached = 0] = args;
  return ModelCatalog.openaiCost({ model, input, output, cached });
}

/** @deprecated Use `ModelCatalog.anthropicCost` instead. */
export function anthropicCost(model: string, usage: IAnthropicUsage): number {
  return ModelCatalog.anthropicCost(model, usage);
}
