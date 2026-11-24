import { aiOverRest } from '../speech/transcriber';
import type { IAiBinding } from '../speech/transcriber';

// Provider-neutral page copy translation behind the ITranslator port, with adapters for
// OpenAI-compatible chat completions, Anthropic Messages, and Cloudflare Workers AI.

export interface ITranslateSegment {
  readonly text: string;
  readonly role?: string;
}

export interface ITranslateContext {
  readonly page?: string;
  readonly instructions?: string;
}

export interface ITranslator {
  translate(segments: readonly ITranslateSegment[], from: string, to: string, context: ITranslateContext): Promise<readonly string[]>;
}

export interface ITranslationPrompt {
  readonly system: string;
  readonly user: string;
}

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

export type TSettingReader = (name: string) => Promise<string | null>;

export const DEFAULT_TRANSLATION_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
export const DEFAULT_OPENAI_TRANSLATION_MODEL = 'gpt-4o-mini';
export const DEFAULT_ANTHROPIC_TRANSLATION_MODEL = 'claude-3-5-haiku-latest';
export const DEFAULT_OPENROUTER_TRANSLATION_MODEL = 'openai/gpt-4o-mini';

const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
const DEFAULT_OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

const LANGUAGE_NAMES: Readonly<Record<string, string>> = {
  en: 'English', es: 'Spanish', fr: 'French', de: 'German', pt: 'Portuguese', it: 'Italian',
  ru: 'Russian', ja: 'Japanese', ko: 'Korean', zh: 'Chinese (Simplified)', ar: 'Arabic',
  nl: 'Dutch', pl: 'Polish', tr: 'Turkish', uk: 'Ukrainian', hi: 'Hindi',
};

const nameOf = (code: string): string => LANGUAGE_NAMES[code] ?? code;

/**
 * One translated string out of an item of the answer: a string — or the input's own shape
 * mirrored back, `{ "role": …, "text": … }`. Handed a single string, the model answers that way
 * every time (seen on llama 3.3: `[{"role":"text · text","text":"Hola, mundo"}]`).
 */
const stringOf = (item: unknown): string | null => {
  if (typeof item === 'string') return item;
  if (!item || typeof item !== 'object') return null;
  const { translation, text } = item as { translation?: unknown; text?: unknown };
  if (typeof translation === 'string') return translation;
  return typeof text === 'string' ? text : null;
};

/** Extract the first JSON array in a model's answer (models often wrap it in prose or fences). */
export function parseTranslationAnswer(raw: string, expected: number): string[] {
  const start = raw.indexOf('[');
  const end = raw.lastIndexOf(']');
  if (start === -1 || end <= start) throw new Error(`translator: no JSON array in the answer (${raw.slice(0, 160)})`);
  const parsed = JSON.parse(raw.slice(start, end + 1)) as unknown;
  const strings = Array.isArray(parsed) ? parsed.map(stringOf) : [];
  if (strings.length !== expected || strings.some((item) => item === null)) {
    throw new Error(`translator: expected ${expected} strings (${raw.slice(0, 160)})`);
  }
  return strings as string[];
}

function anthropicTextOf(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  const texts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const candidate = block as { type?: unknown; text?: unknown };
    if (candidate.type === 'text' && typeof candidate.text === 'string') {
      texts.push(candidate.text);
    }
  }
  return texts.length > 0 ? texts.join('') : null;
}

/**
 * Extract the model's text out of whatever envelope the provider returns: Workers AI
 * `{ response }`, OpenAI-compatible `{ choices: [{ message: { content } }] }`, Anthropic
 * `{ content: [{ type: 'text', text }] }`, or a `{ result | response | output }` wrapper.
 */
export function textOfTranslationAnswer(result: unknown): string {
  const seen = new Set<unknown>();
  const dig = (value: unknown): string | null => {
    if (!value || typeof value !== 'object' || seen.has(value)) return null;
    seen.add(value);
    const v = value as Record<string, unknown>;
    if (typeof v.response === 'string') return v.response;
    const choice = Array.isArray(v.choices)
      ? (v.choices[0] as { message?: { content?: unknown }; text?: unknown } | undefined)
      : undefined;
    if (typeof choice?.message?.content === 'string') return choice.message.content;
    if (typeof choice?.text === 'string') return choice.text;
    const anthropic = anthropicTextOf(v.content);
    if (anthropic !== null) return anthropic;
    return dig(v.result) ?? dig(v.response) ?? dig(v.output);
  };
  const text = dig(result);
  if (text === null) {
    let glimpse = '';
    try {
      glimpse = JSON.stringify(result).slice(0, 300);
    } catch {
      glimpse = String(result);
    }
    throw new Error(`translator: the model answered without text (${glimpse})`);
  }
  return text;
}

/** Build the system instruction and JSON user payload for translating a page's copy segments. */
export function buildTranslationPrompt(
  segments: readonly ITranslateSegment[],
  from: string,
  to: string,
  context: ITranslateContext,
): ITranslationPrompt {
  const system = [
    `You translate the copy of one web page from ${nameOf(from)} to ${nameOf(to)}.`,
    'The input is a JSON object: "page" says what the page is, "notes" are the author\'s instructions for this translation,'
      + ' and "strings" lists the page\'s texts IN THE ORDER THEY APPEAR, each with its "role" — the block that shows it and the setting'
      + ' (a heading, a paragraph, a button, a list, a table, an image\'s alt text, the page title).',
    'Read the strings as one text: keep terms consistent across them; a button or a link stays short and actionable, a heading stays a heading.',
    'Follow the author\'s notes — they win over your own judgement (for example, text they ask to keep in the original language stays as it is).',
    'Answer with ONLY a JSON array of the translated strings — plain strings, not objects: one per input string, same length, same order,'
      + ' even when there is a single string (["…"]).',
    'Keep inline markup exactly as it is: **bold**, *italic*, `code`, [link text](url) — translate the text inside, never the urls.',
    'Keep line breaks and separators (such as | between table cells) where they are.',
    'Keep product names, brand names and placeholders untouched. Do not add notes or explanations.',
  ].join(' ');
  const input = {
    ...(context.page ? { page: context.page } : {}),
    ...(context.instructions ? { notes: context.instructions } : {}),
    strings: segments.map(({ text, role }) => (role ? { role, text } : { text })),
  };
  return { system, user: JSON.stringify(input) };
}

export class WorkersAiTranslator implements ITranslator {
  constructor(
    private readonly ai: IAiBinding,
    private readonly model = DEFAULT_TRANSLATION_MODEL,
  ) {}

  async translate(
    segments: readonly ITranslateSegment[],
    from: string,
    to: string,
    context: ITranslateContext,
  ): Promise<readonly string[]> {
    const { system, user } = buildTranslationPrompt(segments, from, to, context);
    const result = await this.ai.run(this.model, {
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      max_tokens: 4096,
      temperature: 0.2,
    });
    return parseTranslationAnswer(textOfTranslationAnswer(result), segments.length);
  }
}

/** Translator backed by any OpenAI-compatible `/chat/completions` endpoint (OpenAI, OpenRouter, Ollama, vLLM, etc.). */
export function openAiCompatibleTranslator(options: IOpenAiTranslatorOptions = {}): ITranslator {
  const baseUrl = (options.baseUrl ?? DEFAULT_OPENAI_BASE_URL).replace(/\/+$/, '');
  const model = options.model ?? DEFAULT_OPENAI_TRANSLATION_MODEL;
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    translate: async (segments, from, to, context) => {
      const { system, user } = buildTranslationPrompt(segments, from, to, context);
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;

      const res = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
          max_tokens: 4096,
          temperature: 0.2,
        }),
      });
      if (!res.ok) {
        const said = (await res.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 300);
        throw new Error(`translator: ${model} refused (${res.status})${said ? `: ${said}` : ''}`);
      }
      const body = await res.json().catch(() => null) as unknown;
      return parseTranslationAnswer(textOfTranslationAnswer(body), segments.length);
    },
  };
}

/** Translator backed by the Anthropic Messages API (`/v1/messages`). */
export function anthropicTranslator(options: IAnthropicTranslatorOptions): ITranslator {
  const baseUrl = (options.baseUrl ?? DEFAULT_ANTHROPIC_BASE_URL).replace(/\/+$/, '');
  const model = options.model ?? DEFAULT_ANTHROPIC_TRANSLATION_MODEL;
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    translate: async (segments, from, to, context) => {
      const { system, user } = buildTranslationPrompt(segments, from, to, context);
      const res = await fetchImpl(`${baseUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': options.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: 4096,
          temperature: 0.2,
          system,
          messages: [{ role: 'user', content: user }],
        }),
      });
      if (!res.ok) {
        const said = (await res.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 300);
        throw new Error(`translator: ${model} refused (${res.status})${said ? `: ${said}` : ''}`);
      }
      const body = await res.json().catch(() => null) as unknown;
      return parseTranslationAnswer(textOfTranslationAnswer(body), segments.length);
    },
  };
}

async function readSetting(setting: TSettingReader, name: string): Promise<string | null> {
  const value = (await setting(name))?.trim();
  return value ? value : null;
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
export async function translatorOfSettings(
  setting: TSettingReader,
  fetchImpl?: typeof fetch,
): Promise<ITranslator | null> {
  const customUrl = await readSetting(setting, 'TRANSLATION_API_URL');
  if (customUrl) {
    const [apiKey, model] = await Promise.all([
      readSetting(setting, 'TRANSLATION_API_KEY'),
      readSetting(setting, 'TRANSLATION_MODEL'),
    ]);
    return openAiCompatibleTranslator({
      baseUrl: customUrl,
      ...(apiKey ? { apiKey } : {}),
      ...(model ? { model } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
    });
  }

  const openaiKey = await readSetting(setting, 'OPENAI_API_KEY');
  if (openaiKey) {
    const model = await readSetting(setting, 'TRANSLATION_MODEL');
    return openAiCompatibleTranslator({
      baseUrl: DEFAULT_OPENAI_BASE_URL,
      apiKey: openaiKey,
      model: model ?? DEFAULT_OPENAI_TRANSLATION_MODEL,
      ...(fetchImpl ? { fetchImpl } : {}),
    });
  }

  const anthropicKey = await readSetting(setting, 'ANTHROPIC_API_KEY');
  if (anthropicKey) {
    const [model, baseUrl] = await Promise.all([
      readSetting(setting, 'TRANSLATION_MODEL'),
      readSetting(setting, 'ANTHROPIC_BASE_URL'),
    ]);
    return anthropicTranslator({
      apiKey: anthropicKey,
      ...(baseUrl ? { baseUrl } : {}),
      model: model ?? DEFAULT_ANTHROPIC_TRANSLATION_MODEL,
      ...(fetchImpl ? { fetchImpl } : {}),
    });
  }

  const openrouterKey = await readSetting(setting, 'OPENROUTER_API_KEY');
  if (openrouterKey) {
    const model = await readSetting(setting, 'TRANSLATION_MODEL');
    return openAiCompatibleTranslator({
      baseUrl: DEFAULT_OPENROUTER_BASE_URL,
      apiKey: openrouterKey,
      model: model ?? DEFAULT_OPENROUTER_TRANSLATION_MODEL,
      ...(fetchImpl ? { fetchImpl } : {}),
    });
  }

  const [cfToken, cfAccountId] = await Promise.all([
    readSetting(setting, 'CLOUDFLARE_API_TOKEN'),
    readSetting(setting, 'CLOUDFLARE_ACCOUNT_ID'),
  ]);
  if (cfToken && cfAccountId) {
    const model = await readSetting(setting, 'TRANSLATION_MODEL');
    return new WorkersAiTranslator(
      aiOverRest({ accountId: cfAccountId, token: cfToken, ...(fetchImpl ? { fetchImpl } : {}) }),
      model ?? DEFAULT_TRANSLATION_MODEL,
    );
  }

  return null;
}
