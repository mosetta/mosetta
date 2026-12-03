// LANGUAGE ADDRESSING — how a page's address names its language. The platform owns it: the router
// reads the language off an address, the server writes canonical addresses and the sitemap, and
// blocks never learn it — they ask for "this path" or "this page in German" (`useHref` in
// @mosetta/react), and `resolveHref` below puts the language where the scheme says. One scheme
// today — the language as the path's first segment, none for the project's default
// (`/ru/blog/x`) — behind a port, so another (a suffix, a subdomain) is a new scheme, not a change
// of every block.

/**
 * @doc Language addressing
 *
 * How a page's address names its language, and how a block links to a path of its site without
 * ever writing the language itself. A project has a set of languages (`ILanguageSet`: two-letter
 * codes, the default first) and an address carries one of them where the SCHEME puts it. A block
 * asks for "this path" or "this page in German" and gets the address back with the language in
 * place: `resolveHref` makes it, `isCurrentPath` tells whether a path is where the reader is. In a
 * React block both are wrapped by {@link @mosetta/react/hooks/useHref|useHref} and `useIsCurrent`,
 * which take the context off the page's route ({@link models/pageModels#the-route-match|the route
 * match}).
 *
 * The server reads the language off a request with the scheme (`languageScheme(name).read`),
 * matches what is left of the path against the pages' {@link routing|route patterns}, and writes
 * canonical addresses and the sitemap with `pathInLanguage`. `isRightToLeft(lang)` says whether a
 * page in a language is laid out mirrored (Arabic, Hebrew, Persian, Urdu).
 */

/**
 * @topic The prefix scheme
 *
 * One scheme exists today, `prefix`: the language is the path's first segment, and the project's
 * default language has none.
 *
 * | address | language | path matched against the routes |
 * |---|---|---|
 * | `/blog/x` | the default | `/blog/x` |
 * | `/ru/blog/x` | `ru` | `/blog/x` |
 * | `/ru` | `ru` | `/` |
 * | `/en/blog/x`, English the default | `en`, named | `/blog/x` |
 * | `/de/blog/x`, German not a project language | the default | `/de/blog/x` |
 *
 * `read(pathname, languages)` gives `{ lang, path, named }` (`ILanguageOfAddress`): `named` says
 * the address spelled the language out, which the default may be too. `write(path, lang,
 * languages)` puts a language in front of a path, and leaves the path as it is for the default
 * language and for any language the project has not. `languageScheme(name)` gives a scheme by
 * name — the default one for any name it does not know — and `pathInLanguage(path, lang,
 * languages)` is the default scheme's `write`. A scheme is a port (`ILanguageScheme`): a suffix
 * or a subdomain would be another scheme behind the same two calls, not a change to any block.
 */

/**
 * @topic Addresses for blocks
 *
 * `resolveHref(context, target, options)` gives the address a block links to. The context
 * (`IHrefContext`) is where the reader is: the current page's `path` without its language, its
 * `search` (the whole query, as a map), the reader's `lang`, and the project's `addressing` — the
 * scheme and the languages, as the server stamped them on the route (`IAddressing`). The target
 * is a path of this site as its author wrote it, never with a language in it:
 *
 * | target | gives |
 * |---|---|
 * | `/blog` | that path, in the reader's language |
 * | `world` | a path relative to the current page: `/blog/world` from `/blog/hello` |
 * | `?page=3` | the current page with that query |
 * | nothing | the current page, its query kept |
 * | `https://…`, `mailto:…`, `#top` | returned as it is — no language of ours belongs there |
 *
 * `options.lang` asks for another language than the reader's (a language switcher).
 * `options.query` is merged into the current page's query when the target is the current page
 * (`null` removes a key) and is the whole query for any other path. Without `addressing` in the
 * context — a bare static build no server stamped — the path comes back with no language at all.
 *
 * `isCurrentPath(context, target, under)` says whether a path is where the reader is: exactly,
 * or with `under`, anywhere beneath it (`/blog` is current under `/blog/hello`). The link to it
 * can then carry `aria-current`, which the styler's `current` state styles
 * ({@link styler#parts-and-states|parts and states}) — the ui kit's link block does both, see
 * {@link @mosetta/ui-kit-react/link#current-page|the current page}.
 */

/**
 * @example Linking in the reader's language
 *
 * ```ts
 * import { isCurrentPath, resolveHref } from '@mosetta/core';
 * import type { IHrefContext } from '@mosetta/core';
 *
 * // a Russian reader on /ru/blog/hello?page=2 — what the server stamped on the route
 * const context: IHrefContext = {
 *   path: '/blog/hello',
 *   search: { page: '2' },
 *   lang: 'ru',
 *   addressing: { scheme: 'prefix', languages: ['en', 'ru', 'de'], defaultLanguage: 'en' },
 * };
 *
 * resolveHref(context, '/blog');                                         // '/ru/blog'
 * resolveHref(context, '/blog', { lang: 'en' });                         // '/blog' — the default has no prefix
 * resolveHref(context, undefined, { lang: 'de' });                       // '/de/blog/hello?page=2' — this page in German
 * resolveHref(context, undefined, { query: { page: null, tag: 'ai' } }); // '/ru/blog/hello?tag=ai'
 * resolveHref(context, 'https://example.org/x');                         // 'https://example.org/x', untouched
 *
 * isCurrentPath(context, '/blog/hello');                                 // true
 * isCurrentPath(context, '/blog', true);                                 // true — the reader is under /blog
 * ```
 */

/**
 * @pitfall A language written into the target
 *
 * A target is a path without its language: `resolveHref` puts the language in, so
 * `resolveHref(context, '/ru/blog')` gives `/ru/ru/blog` for a Russian reader and `/ru/blog` for
 * an English one — a wrong page for both. The sign is a doubled prefix in the links, or links
 * that keep one language whatever the reader's is. Pass the path as the site's author writes it
 * (`/blog`) and ask for another language through `options.lang`.
 */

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

function mergeCurrentQuery(
  search: Readonly<Record<string, string>>,
  patch?: Readonly<Record<string, string | null>>,
): string {
  const merged = new Map(Object.entries(search));
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === null) merged.delete(key);
    else merged.set(key, value);
  }
  return queryString(merged);
}

function resolveTargetQuery(partsSearch: string, query?: Readonly<Record<string, string | null>>): string {
  if (!query) return partsSearch;
  return queryString(Object.entries(query).filter((e): e is [string, string] => e[1] !== null));
}

function writeAddressedPath(path: string, context: IHrefContext, lang: string): string {
  const { addressing } = context;
  return addressing ? languageScheme(addressing.scheme).write(path, lang, addressing) : path;
}

/**
 * The address a block links to: `target` is a path of this site as its author wrote it (`/blog`,
 * `blog/x` relative to the page, `?page=2`), or nothing for the current page; the language goes
 * where the scheme puts it — the reader's, or the one asked for. An address of another site, a
 * `mailto:`, a bare `#fragment` is returned as it is: no language of ours belongs there.
 */
export function resolveHref(context: IHrefContext, target?: string, options: IHrefOptions = {}): string {
  if (target !== undefined && (EXTERNAL_RE.test(target) || target.startsWith('#'))) return target;
  const lang = options.lang ?? context.lang ?? context.addressing?.defaultLanguage ?? '';
  const currentPath = context.path || '/';
  if (target === undefined || target === '') {
    return `${writeAddressedPath(currentPath, context, lang)}${mergeCurrentQuery(context.search, options.query)}`;
  }
  const parts = partsOf(target, currentPath);
  const own = resolveTargetQuery(parts.search, options.query);
  return `${writeAddressedPath(parts.path, context, lang)}${own}${parts.hash}`;
}

/** whether a path (as its author wrote it) is where the reader is — exactly, or anywhere under it */
export function isCurrentPath(context: IHrefContext, target: string, under = false): boolean {
  if (EXTERNAL_RE.test(target) || target.startsWith('#')) return false;
  const own = partsOf(target, context.path || '/').path;
  const here = context.path || '/';
  if (here === own) return true;
  return under && here.startsWith(own.endsWith('/') ? own : `${own}/`);
}
