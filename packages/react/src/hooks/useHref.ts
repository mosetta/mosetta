/**
 * @doc Addresses of the site
 *
 * A block names a path of the site as its author wrote it — `/blog`, `blog/x`, or nothing for the
 * page itself — and gets the address in the reader's language, or in the one it asks for:
 * `useHref('/blog')` is `/ru/blog` for a Russian reader. Where the language goes in an address is
 * the site's business, stamped into the route by the server; no block writes it. `useHrefBuilder()`
 * gives the same as a function for a block that makes many addresses (a list, a language switcher);
 * `useNavigate()` goes there — in place through the client router, or by a whole document load
 * where the router is inert; `useIsCurrent(path, { under })` says whether the reader is there;
 * `useLanguages()` names the project's languages and the one being read. The route itself is
 * {@link useRoute}.
 */

/**
 * @example This page in another language, with a query
 *
 * ```ts
 * const german = useHref(undefined, { lang: 'de' }); // this page in German, its query kept
 * const narrowed = useHref(undefined, { query: { category: 'ai' } }); // this page, ?category=ai
 * const hrefOf = useHrefBuilder();
 * const links = articles.map((a) => hrefOf(a.pattern)); // many addresses, one hook
 * ```
 */

import { useMemo } from 'react';
import { isCurrentPath, resolveHref } from '@mosetta/core/internal';
import type { IHrefContext, IHrefOptions } from '@mosetta/core/internal';
import { useRoute } from './useRoute';
import { useRouter } from './useRouter';

// ADDRESSES WITHOUT LANGUAGE: a block names a path of the site as its author wrote it — `/blog`,
// `blog/x`, or nothing for the page itself — and gets the address in the reader's language, or in
// the one it asks for. Where the language goes in an address is the platform's business (the
// scheme the server stamps into the route); no block writes it.
//
//   const href = useHref('/blog');                          // /ru/blog for a Russian reader
//   const german = useHref(undefined, { lang: 'de' });      // this page in German, its query kept
//   const narrowed = useHref(undefined, { query: { category: 'ai' } });

export type { IHrefOptions } from '@mosetta/core/internal';

function useHrefContext(): IHrefContext {
  const route = useRoute();
  return useMemo(() => ({
    path: route?.path ?? '/',
    search: route?.search ?? {},
    lang: route?.lang,
    addressing: route?.addressing,
  }), [route]);
}

/** the address of a path of this site (or of this page), in the reader's language or the one asked for */
export function useHref(target?: string, options?: IHrefOptions): string {
  return resolveHref(useHrefContext(), target, options);
}

/** the same, as a function — for a block that makes many addresses (a list, a language switcher) */
export function useHrefBuilder(): (target?: string, options?: IHrefOptions) => string {
  const context = useHrefContext();
  return useMemo(() => (target?: string, options?: IHrefOptions) => resolveHref(context, target, options), [context]);
}

/**
 * Go to a path of this site in the reader's language — in place through the client router,
 * or by a whole document load where the router is inert or does not take the address.
 */
export function useNavigate(): (target?: string, options?: IHrefOptions) => void {
  const build = useHrefBuilder();
  const router = useRouter();
  return useMemo(() => (target?: string, options?: IHrefOptions) => {
    const href = build(target, options);
    void router.navigate(href).then((taken) => {
      if (!taken && typeof window !== 'undefined') window.location.assign(href);
    });
  }, [build, router]);
}

/** whether a path of this site is where the reader is — exactly, or (`under`) anywhere beneath it */
export function useIsCurrent(target: string, options: { under?: boolean } = {}): boolean {
  return isCurrentPath(useHrefContext(), target, options.under === true);
}

/** the languages of the project and the one being read — a language switcher's business only */
export function useLanguages(): { readonly current: string; readonly all: readonly string[] } {
  const route = useRoute();
  const addressing = route?.addressing;
  return useMemo(() => ({
    current: route?.lang ?? addressing?.defaultLanguage ?? 'en',
    all: addressing?.languages ?? [route?.lang ?? 'en'],
  }), [route, addressing]);
}
