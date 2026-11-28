import { Errors } from '@mosetta/core';
import { TranslationError } from '../errors';

export interface ITranslateSegment {
  readonly text: string;
  readonly role?: string;
}

export interface ITranslateContext {
  readonly page?: string;
  readonly instructions?: string;
}

export interface ITranslationPrompt {
  readonly system: string;
  readonly user: string;
}

export interface ITranslationRequest {
  readonly segments: readonly ITranslateSegment[];
  readonly from: string;
  readonly to: string;
  readonly context: ITranslateContext;
}

export type TTranslateArgs = readonly [
  segments: readonly ITranslateSegment[],
  from: string,
  to: string,
  context: ITranslateContext,
];

export interface ITranslator {
  translate(...args: TTranslateArgs): Promise<readonly string[]>;
}

const LANGUAGE_NAMES: Readonly<Record<string, string>> = {
  en: 'English', es: 'Spanish', fr: 'French', de: 'German', pt: 'Portuguese', it: 'Italian',
  ru: 'Russian', ja: 'Japanese', ko: 'Korean', zh: 'Chinese (Simplified)', ar: 'Arabic',
  nl: 'Dutch', pl: 'Polish', tr: 'Turkish', uk: 'Ukrainian', hi: 'Hindi',
};

function languageNameOf(code: string): string {
  return LANGUAGE_NAMES[code] ?? code;
}

/**
 * Extract one translated string from an answer item: either a plain string or the input
 * shape mirrored back (`{ role, text }` / `{ translation }`).
 */
function extractStringItem(item: unknown): string | null {
  if (typeof item === 'string') return item;
  if (!item || typeof item !== 'object') return null;
  const candidate = item as { translation?: unknown; text?: unknown };
  if (typeof candidate.translation === 'string') return candidate.translation;
  return typeof candidate.text === 'string' ? candidate.text : null;
}

function extractAnthropicText(content: unknown): string | null {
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

function extractChoiceText(choices: unknown): string | null {
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0] as { message?: { content?: unknown }; text?: unknown } | undefined;
  if (typeof first?.message?.content === 'string') return first.message.content;
  if (typeof first?.text === 'string') return first.text;
  return null;
}

function digText(value: unknown, seen: Set<unknown>): string | null {
  if (!value || typeof value !== 'object' || seen.has(value)) return null;
  seen.add(value);
  const record = value as Record<string, unknown>;
  if (typeof record.response === 'string') return record.response;

  const choiceText = extractChoiceText(record.choices);
  if (choiceText !== null) return choiceText;

  const anthropicText = extractAnthropicText(record.content);
  if (anthropicText !== null) return anthropicText;

  return digText(record.result, seen)
    ?? digText(record.response, seen)
    ?? digText(record.output, seen);
}

function safeGlimpse(value: unknown): string {
  try {
    return (JSON.stringify(value) ?? String(value)).slice(0, 300);
  } catch {
    // fallback: circular or non-serializable envelopes fall back to String()
    return String(value).slice(0, 300);
  }
}

/** Prompt construction, provider-envelope extraction, and answer parsing for page translation. */
export class TranslationCodec {
  /** Build the system instruction and JSON user payload for translating page copy segments. */
  static buildPrompt(request: ITranslationRequest): ITranslationPrompt {
    const system = [
      `You translate the copy of one web page from ${languageNameOf(request.from)} to ${languageNameOf(request.to)}.`,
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
      ...(request.context.page ? { page: request.context.page } : {}),
      ...(request.context.instructions ? { notes: request.context.instructions } : {}),
      strings: request.segments.map(({ text, role }) => (role ? { role, text } : { text })),
    };
    return { system, user: JSON.stringify(input) };
  }

  /**
   * Extract model text from Workers AI `{ response }`, OpenAI `{ choices }`,
   * Anthropic `{ content }`, or nested `{ result | response | output }` envelopes.
   */
  static extractText(result: unknown): string {
    const text = digText(result, new Set());
    if (text === null) {
      throw TranslationError.emptyResponse(safeGlimpse(result));
    }
    return text;
  }

  /** Extract and validate the JSON array of translated strings from a model response. */
  static parseAnswer(raw: string, expected: number): string[] {
    const start = raw.indexOf('[');
    const end = raw.lastIndexOf(']');
    if (start === -1 || end <= start) {
      throw TranslationError.noJsonArray(raw);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.slice(start, end + 1)) as unknown;
    } catch (caught) {
      throw TranslationError.invalidJson(raw, Errors.toError(caught));
    }

    const strings = Array.isArray(parsed) ? parsed.map(extractStringItem) : [];
    if (strings.length !== expected || strings.some((item) => item === null)) {
      throw TranslationError.unexpectedCount(expected, raw);
    }
    return strings as string[];
  }
}

/** @deprecated Use `TranslationCodec.buildPrompt` instead. */
export function buildTranslationPrompt(...args: TTranslateArgs): ITranslationPrompt {
  const [segments, from, to, context] = args;
  return TranslationCodec.buildPrompt({ segments, from, to, context });
}

/** @deprecated Use `TranslationCodec.extractText` instead. */
export function textOfTranslationAnswer(result: unknown): string {
  return TranslationCodec.extractText(result);
}

/** @deprecated Use `TranslationCodec.parseAnswer` instead. */
export function parseTranslationAnswer(raw: string, expected: number): string[] {
  return TranslationCodec.parseAnswer(raw, expected);
}
