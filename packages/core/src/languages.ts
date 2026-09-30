// A page's address in a language — shared by the server (canonical addresses, the sitemap) and
// blocks (a link that keeps the reader's language, a language switcher): the project's default
// language has no prefix, every other leads the path with its code (`/ru/blog/x`).

export interface ILanguageSet {
  /** ISO 639-1 codes, the default first */
  readonly languages: readonly string[];
  readonly defaultLanguage: string;
}

/** a path in a language: the default language has no prefix, the others lead with theirs */
export function pathInLanguage(pathname: string, lang: string, languages: ILanguageSet): string {
  if (lang === languages.defaultLanguage || !languages.languages.includes(lang)) return pathname;
  return pathname === '/' ? `/${lang}` : `/${lang}${pathname}`;
}

/** languages written right to left — a page in one of them is laid out mirrored */
const RTL = new Set(['ar', 'he', 'fa', 'ur']);
export const isRightToLeft = (lang: string | undefined): boolean => RTL.has((lang ?? '').split('-')[0].toLowerCase());
