// LANGUAGE ADDRESSING and the TRANSLATOR PORT — the only part of localization the platform
// owns. Which languages a project's addresses serve is its content config (`config.json`:
// `languages`, `defaultLanguage`); the language of a request is the first path segment when it
// names one (`/ru/blog/x`), the default otherwise. The WORDS in each language are not here: they
// belong to a block (a reference provider) the page places like any other, which reads the
// request's language off the route — all but the page's words ABOUT itself (its meta's title and
// description), which the head and the article lists need before any block renders: the meta
// carries them per language. The translator is a host service behind a port.

export interface ILanguages {
  /** ISO 639-1 codes, the default first */
  readonly languages: readonly string[];
  readonly defaultLanguage: string;
}

export const DEFAULT_LANGUAGES: ILanguages = { languages: ['en'], defaultLanguage: 'en' };

const CODE_RE = /^[a-z]{2}(-[a-z]{2})?$/i;

/** the content config's language block, validated; anything odd → the single default */
export function parseLanguages(config: unknown): ILanguages {
  const raw = config as { languages?: unknown; defaultLanguage?: unknown } | null;
  const list = Array.isArray(raw?.languages) ? raw.languages.filter((l): l is string => typeof l === 'string' && CODE_RE.test(l)).map((l) => l.toLowerCase()) : [];
  if (!list.length) return DEFAULT_LANGUAGES;
  const preferred = typeof raw?.defaultLanguage === 'string' ? raw.defaultLanguage.toLowerCase() : list[0];
  const defaultLanguage = list.includes(preferred) ? preferred : list[0];
  return { languages: [defaultLanguage, ...list.filter((l) => l !== defaultLanguage)], defaultLanguage };
}

export interface ILanguageOfPath {
  readonly lang: string;
  /** the path with the language prefix removed — what the route table is matched against */
  readonly pathname: string;
  /** the request named the language in the path (the default may be named too) */
  readonly prefixed: boolean;
}

import { Errors, languageScheme } from '@mosetta/core';
import { ContentInvariantError } from './errors';

export { isRightToLeft, pathInLanguage } from '@mosetta/core';

/** `/ru/blog/x` → ru + `/blog/x`; `/blog/x` → the default; an unknown first segment is not a language */
export function languageOfPath(pathname: string, languages: ILanguages): ILanguageOfPath {
  const { lang, path, named } = languageScheme('prefix').read(pathname, languages);
  return { lang, pathname: path, prefixed: named };
}

// ---- the page's words about itself, in a language ----

interface IMetaWithWords {
  readonly title?: string;
  readonly description?: string;
  readonly i18n?: Readonly<Record<string, { readonly title?: string; readonly description?: string }>>;
}

/**
 * The meta a reader of `lang` gets: the title and description in their language where the page
 * has them, the original otherwise. The other languages are left out — a reader never needs them.
 */
export function metaInLanguage<TMeta extends IMetaWithWords>(meta: TMeta | undefined, lang: string): Omit<TMeta, 'i18n'> | undefined {
  if (!meta) return meta;
  const { i18n, ...own } = meta;
  const words = i18n && typeof i18n === 'object' ? i18n[lang] : undefined;
  if (!words || typeof words !== 'object') return own;
  const out: Record<string, unknown> = { ...own };
  for (const key of ['title', 'description'] as const) {
    const word = words[key];
    if (typeof word === 'string' && word.trim()) out[key] = word;
  }
  return out as Omit<TMeta, 'i18n'>;
}

// ---- translation: the port, the wire protocol, the shared handler ----

/** one string to translate, and what it is on the page */
export interface ITranslateSegment {
  readonly text: string;
  /** what reads it — the block and its setting (`heading · text`, `button · text`), or `page title` */
  readonly role?: string;
}

/** what a translator is told about the page as a whole */
export interface ITranslateContext {
  /** what the page is: its title and description in the original */
  readonly page?: string;
  /** the author's notes: what to leave untranslated, the tone, the terms */
  readonly instructions?: string;
}

/**
 * The TRANSLATOR PORT: the strings of one page in, the same strings translated out, in the same
 * order. The strings come in the page's order, each with what it is on the page, together with
 * what the page is about and the author's notes — a heading, a button and a table cell are
 * translated differently, and an English lesson keeps its English examples. Where the words come
 * from is the host's business (a Workers AI model, a paid API, an echo in dev).
 */
export interface ITranslator {
  translate(segments: readonly ITranslateSegment[], from: string, to: string, context: ITranslateContext): Promise<readonly string[]>;
}

/** dev's translator: marks the string with the target language, so a "translation" is visibly one */
export const echoTranslator: ITranslator = {
  translate: (segments, _from, to) => Promise.resolve(segments.map(({ text }) => `[${to}] ${text}`)),
};

/** the host's translation endpoint — POST an ITranslateRequest, receive an ITranslateResponse */
export const TRANSLATE_PATH = '/__mosetta__/translate';

export interface ITranslateItem {
  readonly id: string;
  readonly text: string;
  readonly role?: string;
}

export interface ITranslateRequest {
  readonly from: string;
  readonly to: string;
  /** in the page's order */
  readonly items: readonly ITranslateItem[];
  readonly context?: ITranslateContext;
}

export interface ITranslateResponse {
  readonly items: readonly { readonly id: string; readonly text: string }[];
}

export const MAX_TRANSLATE_ITEMS = 200;
export const MAX_TRANSLATE_CHARS = 40_000;
/** the longest role, page summary and notes the endpoint accepts */
export const MAX_TRANSLATE_ROLE = 200;
export const MAX_TRANSLATE_CONTEXT = 4000;

const jsonResponse = (body: unknown, status: number): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

function isValidTranslateItem(item: ITranslateItem): boolean {
  const validBase = Boolean(item) && typeof item.id === 'string' && typeof item.text === 'string' && Boolean(item.text.trim());
  const validRole = item.role === undefined || (typeof item.role === 'string' && item.role.length <= MAX_TRANSLATE_ROLE);
  return validBase && validRole;
}

function parseTranslateContext(rawContext: unknown): ITranslateContext | null {
  const raw = (rawContext ?? {}) as Record<string, unknown>;
  const contextText = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
  const context: ITranslateContext = { page: contextText(raw.page), instructions: contextText(raw.instructions) };
  if ((context.page?.length ?? 0) > MAX_TRANSLATE_CONTEXT || (context.instructions?.length ?? 0) > MAX_TRANSLATE_CONTEXT) {
    return null;
  }
  return context;
}

function parseTranslatePayload(body: ITranslateRequest):
  | { readonly ok: true; readonly from: string; readonly to: string; readonly items: readonly ITranslateItem[]; readonly context: ITranslateContext }
  | { readonly ok: false; readonly code: 'BAD_LANGUAGES' | 'BAD_ITEMS' | 'BAD_CONTEXT' } {
  const { from, to } = body ?? {};
  if (typeof from !== 'string' || !CODE_RE.test(from) || typeof to !== 'string' || !CODE_RE.test(to) || from === to) {
    return { ok: false, code: 'BAD_LANGUAGES' };
  }
  const items: readonly ITranslateItem[] = Array.isArray(body.items) ? (body.items as ITranslateItem[]) : [];
  const totalChars = items.reduce((n, i) => n + (typeof i?.text === 'string' ? i.text.length : 0), 0);
  if (!items.length || items.length > MAX_TRANSLATE_ITEMS || !items.every(isValidTranslateItem) || totalChars > MAX_TRANSLATE_CHARS) {
    return { ok: false, code: 'BAD_ITEMS' };
  }
  const context = parseTranslateContext(body.context);
  if (!context) return { ok: false, code: 'BAD_CONTEXT' };
  return { ok: true, from, to, items, context };
}

/**
 * The endpoint every host shares: validates the request, asks the translator, answers item by
 * item. The host decides WHO may call it (an editor's session on the platform, anyone in dev)
 * and WHICH translator answers — `null` says the host has none (501).
 */
export async function handleTranslate(request: Request, translator: ITranslator | null): Promise<Response> {
  if (request.method !== 'POST') return jsonResponse({ error: { code: 'METHOD_NOT_ALLOWED' } }, 405);
  if (!translator) return jsonResponse({ error: { code: 'NO_TRANSLATOR', message: 'this host has no translator configured' } }, 501);
  let body: ITranslateRequest;
  try {
    body = (await request.json()) as ITranslateRequest;
  } catch {
    // fallback: malformed JSON returns 400 BAD_JSON response
    return jsonResponse({ error: { code: 'BAD_JSON' } }, 400);
  }
  const parsed = parseTranslatePayload(body);
  if (!parsed.ok) return jsonResponse({ error: { code: parsed.code } }, 400);
  try {
    const segments = parsed.items.map((i) => ({ text: i.text, ...(i.role ? { role: i.role } : {}) }));
    const texts = await translator.translate(segments, parsed.from, parsed.to, parsed.context);
    if (texts.length !== parsed.items.length) {
      throw new ContentInvariantError('TRANSLATION_COUNT_MISMATCH', `translator answered ${texts.length} of ${parsed.items.length}`, { status: 502 });
    }
    const answer: ITranslateResponse = { items: parsed.items.map((item, i) => ({ id: item.id, text: texts[i] })) };
    return jsonResponse(answer, 200);
  } catch (caught) {
    return jsonResponse({ error: { code: 'TRANSLATION_FAILED', message: Errors.toError(caught).message } }, 502);
  }
}
