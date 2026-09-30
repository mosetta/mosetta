// LANGUAGE ADDRESSING and the TRANSLATOR PORT — the only part of localization the platform
// owns. Which languages a project's addresses serve is its content config (`config.json`:
// `languages`, `defaultLanguage`); the language of a request is the first path segment when it
// names one (`/ru/blog/x`), the default otherwise. The WORDS in each language are not here: they
// belong to a block (a reference provider) the page places like any other, which reads the
// request's language off the route. The translator is a host service behind a port.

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

export { isRightToLeft, pathInLanguage } from '@mosetta/core';

/** `/ru/blog/x` → ru + `/blog/x`; `/blog/x` → the default; an unknown first segment is not a language */
export function languageOfPath(pathname: string, languages: ILanguages): ILanguageOfPath {
  const m = /^\/([A-Za-z]{2}(?:-[A-Za-z]{2})?)(?=\/|$)/.exec(pathname);
  const code = m?.[1].toLowerCase();
  if (code && languages.languages.includes(code)) {
    return { lang: code, pathname: pathname.slice(m![0].length) || '/', prefixed: true };
  }
  return { lang: languages.defaultLanguage, pathname, prefixed: false };
}

// ---- translation: the port, the wire protocol, the shared handler ----

/**
 * The TRANSLATOR PORT: text in, text out, in the same order. Where the words come from is the
 * host's business (a Workers AI model, a paid API, an echo in dev) — the editor and the content
 * model never learn. Nothing of the page's structure reaches it: the strings only.
 */
export interface ITranslator {
  translate(texts: readonly string[], from: string, to: string): Promise<readonly string[]>;
}

/** dev's translator: marks the string with the target language, so a "translation" is visibly one */
export const echoTranslator: ITranslator = {
  translate: (texts, _from, to) => Promise.resolve(texts.map((text) => `[${to}] ${text}`)),
};

/** the host's translation endpoint — POST an ITranslateRequest, receive an ITranslateResponse */
export const TRANSLATE_PATH = '/__mosetta__/translate';

export interface ITranslateItem {
  readonly id: string;
  readonly text: string;
}

export interface ITranslateRequest {
  readonly from: string;
  readonly to: string;
  readonly items: readonly ITranslateItem[];
}

export interface ITranslateResponse {
  readonly items: readonly ITranslateItem[];
}

export const MAX_TRANSLATE_ITEMS = 200;
export const MAX_TRANSLATE_CHARS = 40_000;

const jsonResponse = (body: unknown, status: number): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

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
    return jsonResponse({ error: { code: 'BAD_JSON' } }, 400);
  }
  const { from, to } = body ?? {};
  if (typeof from !== 'string' || !CODE_RE.test(from) || typeof to !== 'string' || !CODE_RE.test(to) || from === to) {
    return jsonResponse({ error: { code: 'BAD_LANGUAGES' } }, 400);
  }
  const items: readonly ITranslateItem[] = Array.isArray(body.items) ? (body.items as ITranslateItem[]) : [];
  if (!items.length || items.length > MAX_TRANSLATE_ITEMS
    || items.some((i) => !i || typeof i.id !== 'string' || typeof i.text !== 'string' || !i.text.trim())
    || items.reduce((n, i) => n + i.text.length, 0) > MAX_TRANSLATE_CHARS) {
    return jsonResponse({ error: { code: 'BAD_ITEMS' } }, 400);
  }
  try {
    const texts = await translator.translate(items.map((i) => i.text), from, to);
    if (texts.length !== items.length) throw new Error(`translator answered ${texts.length} of ${items.length}`);
    const answer: ITranslateResponse = { items: items.map((item, i) => ({ id: item.id, text: texts[i] })) };
    return jsonResponse(answer, 200);
  } catch (e) {
    return jsonResponse({ error: { code: 'TRANSLATION_FAILED', message: String((e as Error)?.message ?? e) } }, 502);
  }
}
