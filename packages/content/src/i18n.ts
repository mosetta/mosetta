// LOCALIZATION of content. One page tree, many languages: a node's text settings live in the
// default language, and `i18n[lang]` on the node holds the same fields in another language.
// The page's meta localizes the same way. Which languages exist is the project's content config
// (`config.json`: `languages`, `defaultLanguage`); the language of a request is the first path
// segment when it names one (`/ru/blog/x`), the default otherwise. Rendering LOCALIZES the tree
// before anything sees it: overlays applied, `i18n` dropped — blocks never know.
import type { IModuleTreeNodeDoc, IPageDoc, IPageMeta } from './model';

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

/** `/ru/blog/x` → ru + `/blog/x`; `/blog/x` → the default; an unknown first segment is not a language */
export function languageOfPath(pathname: string, languages: ILanguages): ILanguageOfPath {
  const m = /^\/([A-Za-z]{2}(?:-[A-Za-z]{2})?)(?=\/|$)/.exec(pathname);
  const code = m?.[1].toLowerCase();
  if (code && languages.languages.includes(code)) {
    return { lang: code, pathname: pathname.slice(m![0].length) || '/', prefixed: true };
  }
  return { lang: languages.defaultLanguage, pathname, prefixed: false };
}

/** the settings a block reads as text — the fields translation touches and the switcher edits */
export const TRANSLATABLE_KEYS: readonly string[] = ['text', 'title', 'description', 'cite', 'alt', 'label'];
export const META_TRANSLATABLE_KEYS: readonly (keyof IPageMeta)[] = ['title', 'description'];

export type TI18n = Readonly<Record<string, Readonly<Record<string, string>>>>;

const overlayOf = (i18n: unknown, lang: string): Record<string, string> => {
  const table = (i18n as Record<string, unknown> | undefined)?.[lang];
  if (!table || typeof table !== 'object') return {};
  return Object.fromEntries(Object.entries(table as Record<string, unknown>).filter(([, v]) => typeof v === 'string' && v !== '')) as Record<string, string>;
};

/** the translatable strings of a settings object: known text keys holding non-empty strings */
export const translatableOf = (settings: Record<string, unknown>): [string, string][] => Object.entries(settings)
  .filter((e): e is [string, string] => TRANSLATABLE_KEYS.includes(e[0]) && typeof e[1] === 'string' && e[1].trim() !== '');

/** a node's settings as seen in `lang`: the overlay over the base, base text where the overlay is silent */
export function localizedSettings(node: IModuleTreeNodeDoc, lang: string): Record<string, unknown> {
  return { ...(node.settings ?? {}), ...overlayOf((node as { i18n?: unknown }).i18n, lang) };
}

/**
 * The tree in one language: overlays applied on every node and on the meta, `i18n` dropped so a
 * render never ships every language. The default language means "as written" — still dropping
 * `i18n`. Returns whether every translatable string had a translation (the SEO feature decides
 * what an incomplete language deserves).
 */
export function localizeDoc<T extends IModuleTreeNodeDoc>(doc: T, lang: string, languages: ILanguages): { doc: T; complete: boolean } {
  let missing = 0;
  const isDefault = lang === languages.defaultLanguage;
  const walk = (node: IModuleTreeNodeDoc): IModuleTreeNodeDoc => {
    const { i18n, ...rest } = node as IModuleTreeNodeDoc & { i18n?: unknown };
    const overlay = isDefault ? {} : overlayOf(i18n, lang);
    if (!isDefault) missing += translatableOf(node.settings ?? {}).filter(([key]) => !overlay[key]).length;
    return { ...rest, ...(node.settings ? { settings: { ...node.settings, ...overlay } } : {}), children: (node.children ?? []).map(walk) };
  };
  const localized = walk(doc) as T & { meta?: IPageMeta & { i18n?: unknown } };
  const meta = (doc as { meta?: IPageMeta & { i18n?: unknown } }).meta;
  if (meta) {
    const { i18n, ...metaRest } = meta;
    const overlay = isDefault ? {} : overlayOf(i18n, lang);
    const words = metaRest as Record<string, unknown>;
    if (!isDefault) missing += META_TRANSLATABLE_KEYS.filter((k) => typeof words[k] === 'string' && words[k] && !overlay[k]).length;
    (localized as { meta?: unknown }).meta = { ...metaRest, ...overlay };
  }
  return { doc: localized, complete: missing === 0 };
}

/** the tree in an OVERLAY language (never the default) — what a canvas pushes into its preview */
export const localizeOverlay = <T extends IModuleTreeNodeDoc>(doc: T, lang: string): T => localizeDoc(doc, lang, { languages: [lang], defaultLanguage: '' }).doc;

/** a page's meta as seen in `lang`: title/description overlaid, `i18n` dropped */
export function localizedMeta(meta: IPageMeta, lang: string): IPageMeta {
  const { i18n, ...rest } = meta as IPageMeta & { i18n?: unknown };
  return { ...rest, ...overlayOf(i18n, lang) };
}

export interface ITranslationSlot {
  /** a node id, or `meta` for the page's own words */
  readonly nodeId: string;
  readonly field: string;
  readonly text: string;
}

/** what still needs translating into `lang`: every translatable string without an overlay */
export function missingTranslations(doc: IPageDoc, lang: string): ITranslationSlot[] {
  const out: ITranslationSlot[] = [];
  const walk = (node: IModuleTreeNodeDoc) => {
    const overlay = overlayOf((node as { i18n?: unknown }).i18n, lang);
    for (const [field, text] of translatableOf(node.settings ?? {})) if (!overlay[field]) out.push({ nodeId: node.id, field, text });
    for (const child of node.children ?? []) walk(child);
  };
  walk(doc);
  const meta = doc.meta;
  if (meta) {
    const overlay = overlayOf(meta.i18n, lang);
    for (const field of META_TRANSLATABLE_KEYS) {
      const text = meta[field];
      if (typeof text === 'string' && text.trim() && !overlay[field]) out.push({ nodeId: 'meta', field, text });
    }
  }
  return out;
}

/** a node with `i18n[lang]` patched: empty strings remove the entry, an empty table leaves the node */
export function withNodeI18n(node: IModuleTreeNodeDoc, lang: string, patch: Record<string, string>): IModuleTreeNodeDoc {
  const { i18n: raw, ...rest } = node as IModuleTreeNodeDoc & { i18n?: TI18n };
  const table: Record<string, string> = { ...overlayOf(raw, lang) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === '') delete table[key];
    else table[key] = value;
  }
  const i18n: Record<string, Record<string, string>> = { ...(raw ?? {}) };
  if (Object.keys(table).length) i18n[lang] = table;
  else delete i18n[lang];
  return Object.keys(i18n).length ? { ...rest, i18n } : rest;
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
export const TRANSLATE_PATH = '/__distrojs__/translate';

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

/** the node without its translations of `keys` — what an edit of the original does to them */
export function withoutTranslations(node: IModuleTreeNodeDoc, keys: readonly string[]): IModuleTreeNodeDoc {
  const raw = (node as IModuleTreeNodeDoc & { i18n?: TI18n }).i18n;
  if (!raw) return node;
  let out = node;
  for (const lang of Object.keys(raw)) {
    const touched = keys.filter((k) => raw[lang]?.[k] !== undefined);
    if (touched.length) out = withNodeI18n(out, lang, Object.fromEntries(touched.map((k) => [k, ''])));
  }
  return out;
}

/** the meta with `i18n[lang]` patched (empty string removes), the table dropped when empty */
export function withMetaI18n(meta: IPageMeta, lang: string, patch: Record<string, string>): IPageMeta {
  const { i18n: raw, ...rest } = meta as IPageMeta & { i18n?: TI18n };
  const table: Record<string, string> = { ...overlayOf(raw, lang) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === '') delete table[key];
    else table[key] = value;
  }
  const i18n: Record<string, Record<string, string>> = { ...(raw ?? {}) };
  if (Object.keys(table).length) i18n[lang] = table;
  else delete i18n[lang];
  return Object.keys(i18n).length ? { ...rest, i18n } : rest;
}

/** the meta without its translations of `keys` */
export function metaWithoutTranslations(meta: IPageMeta, keys: readonly string[]): IPageMeta {
  const raw = (meta as IPageMeta & { i18n?: TI18n }).i18n;
  if (!raw) return meta;
  let out = meta;
  for (const lang of Object.keys(raw)) {
    const touched = keys.filter((k) => raw[lang]?.[k] !== undefined);
    if (touched.length) out = withMetaI18n(out, lang, Object.fromEntries(touched.map((k) => [k, ''])));
  }
  return out;
}
