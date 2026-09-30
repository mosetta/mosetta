// LANGUAGE ADDRESSING — how a page's address names its language. The platform owns it: the router
// reads the language off an address, the server writes canonical addresses and the sitemap, and
// blocks never learn it — they ask for "this path" or "this page in German" (`useHref` in
// @mosetta/react), and `resolveHref` below puts the language where the scheme says. One scheme
// today — the language as the path's first segment, none for the project's default
// (`/ru/blog/x`) — behind a port, so another (a suffix, a subdomain) is a new scheme, not a change
// of every block.

export interface ILanguageSet {
  /** ISO 639-1 codes, the default first */
  readonly languages: readonly string[];
  readonly defaultLanguage: string;
}

export interface ILanguageOfAddress {
  readonly lang: string;
  /** the address's path with the language taken out — what the route table is matched against */
  readonly path: string;
  /** the address named the language itself (the default may be named too) */
  readonly named: boolean;
}

/** the port: an address → its language and path; a path and a language → the address */
export interface ILanguageScheme {
  read(pathname: string, languages: ILanguageSet): ILanguageOfAddress;
  write(path: string, lang: string, languages: ILanguageSet): string;
}

export type TLanguageSchemeName = 'prefix';

const PREFIX_RE = /^\/([A-Za-z]{2}(?:-[A-Za-z]{2})?)(?=\/|$)/;

/** `/ru/blog/x` ↔ ru + `/blog/x`; the default language has no prefix */
const prefixScheme: ILanguageScheme = {
  read(pathname, languages) {
    const code = PREFIX_RE.exec(pathname)?.[1].toLowerCase();
    if (code && languages.languages.includes(code)) {
      return { lang: code, path: pathname.slice(code.length + 1) || '/', named: true };
    }
    return { lang: languages.defaultLanguage, path: pathname, named: false };
  },
  write(path, lang, languages) {
    if (lang === languages.defaultLanguage || !languages.languages.includes(lang)) return path;
    return path === '/' ? `/${lang}` : `/${lang}${path}`;
  },
};

const SCHEMES: Readonly<Record<TLanguageSchemeName, ILanguageScheme>> = { prefix: prefixScheme };

/** the named scheme; anything unknown is the default one */
export const languageScheme = (name?: string): ILanguageScheme => SCHEMES[name as TLanguageSchemeName] ?? prefixScheme;

/** a path in a language, the default scheme — what the server writes canonical addresses with */
export const pathInLanguage = (path: string, lang: string, languages: ILanguageSet): string => prefixScheme.write(path, lang, languages);

/** languages written right to left — a page in one of them is laid out mirrored */
const RTL = new Set(['ar', 'he', 'fa', 'ur']);
export const isRightToLeft = (lang: string | undefined): boolean => RTL.has((lang ?? '').split('-')[0].toLowerCase());

// ---- addresses for blocks ----

/** what the server stamps for the routing hooks: the scheme and the project's languages */
export interface IAddressing extends ILanguageSet {
  readonly scheme: TLanguageSchemeName;
}

/** where the reader is, as the hooks see it */
export interface IHrefContext {
  /** the current page's path without its language */
  readonly path: string;
  readonly search: Readonly<Record<string, string>>;
  readonly lang?: string;
  readonly addressing?: IAddressing;
}

export interface IHrefOptions {
  /** the address in this language instead of the reader's (a language switcher) */
  readonly lang?: string;
  /**
   * the query: for the current page it is MERGED into the current one (null removes a key); for
   * another path it is the whole query
   */
  readonly query?: Readonly<Record<string, string | null>>;
}

const EXTERNAL_RE = /^([a-z][a-z0-9+.-]*:|\/\/)/i;

/** a target's path, query and fragment, a relative path resolved against the current page */
function partsOf(target: string, currentPath: string): { path: string; search: string; hash: string } {
  const url = new URL(target, `http://site${currentPath}`);
  return { path: url.pathname, search: url.search, hash: url.hash };
}

const queryString = (entries: Iterable<[string, string]>): string => {
  const params = new URLSearchParams([...entries]);
  const s = params.toString();
  return s ? `?${s}` : '';
};

/**
 * The address a block links to: `target` is a path of this site as its author wrote it (`/blog`,
 * `blog/x` relative to the page, `?page=2`), or nothing for the current page; the language goes
 * where the scheme puts it — the reader's, or the one asked for. An address of another site, a
 * `mailto:`, a bare `#fragment` is returned as it is: no language of ours belongs there.
 */
export function resolveHref(context: IHrefContext, target?: string, options: IHrefOptions = {}): string {
  if (target !== undefined && (EXTERNAL_RE.test(target) || target.startsWith('#'))) return target;
  const addressing = context.addressing;
  const lang = options.lang ?? context.lang ?? addressing?.defaultLanguage ?? '';
  const write = (path: string): string => (addressing ? languageScheme(addressing.scheme).write(path, lang, addressing) : path);
  if (target === undefined || target === '') {
    const merged = new Map(Object.entries(context.search));
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value === null) merged.delete(key);
      else merged.set(key, value);
    }
    return `${write(context.path || '/')}${queryString(merged)}`;
  }
  const parts = partsOf(target, context.path || '/');
  const own = options.query
    ? queryString(Object.entries(options.query).filter((e): e is [string, string] => e[1] !== null))
    : parts.search;
  return `${write(parts.path)}${own}${parts.hash}`;
}

/** whether a path (as its author wrote it) is where the reader is — exactly, or anywhere under it */
export function isCurrentPath(context: IHrefContext, target: string, under = false): boolean {
  if (EXTERNAL_RE.test(target) || target.startsWith('#')) return false;
  const own = partsOf(target, context.path || '/').path;
  const here = context.path || '/';
  if (here === own) return true;
  return under && here.startsWith(own.endsWith('/') ? own : `${own}/`);
}
