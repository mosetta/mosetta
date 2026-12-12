// LANGUAGE ADDRESSING — the client/author surface of localization (`@mosetta/content/i18n`).
// Which languages a project's addresses serve lives in its content config (`config.json`:
// `languages`, `defaultLanguage`). Host SSR/routing helpers (`languageOfPath`, `metaInLanguage`)
// and the translation wire protocol/handler live in `@mosetta/content/i18n-host`.

export { isRightToLeft, pathInLanguage } from '@mosetta/core/internal';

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
  const list = Array.isArray(raw?.languages)
    ? raw.languages.filter((l): l is string => typeof l === 'string' && CODE_RE.test(l)).map((l) => l.toLowerCase())
    : [];
  if (!list.length) return DEFAULT_LANGUAGES;
  const preferred = typeof raw?.defaultLanguage === 'string' ? raw.defaultLanguage.toLowerCase() : list[0];
  const defaultLanguage = list.includes(preferred) ? preferred : list[0];
  return { languages: [defaultLanguage, ...list.filter((l) => l !== defaultLanguage)], defaultLanguage };
}
