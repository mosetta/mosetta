import type { IAddressing } from '../languages';
import { IBlueprintNode } from './commonModels';

/**
 * @doc Pages and routes
 *
 * A page as the runtime receives it, and what the address said to it. `IBlueprint` is the root
 * of a page's tree: a node like any other ({@link models/commonModels|tile references and
 * nodes}) with the page's `pattern`, the route pattern its address is matched by
 * ({@link routing|route patterns}); the server adds the `route` it matched for this request, and a page may
 * name a `fallback`, the reference of the block rendered in place of a branch that failed.
 * `IWithPage` is anything that carries a page. The route is absent in a bare static build no
 * server stamped.
 */

/**
 * @topic The route match
 *
 * `IRouteMatch` is what the request URL said to the page's pattern — stamped by the server, read
 * by a block through {@link @mosetta/react/hooks/useRoute|useRoute}, and the same in the browser
 * after a move to another page:
 *
 * | field | holds |
 * |---|---|
 * | `pattern` | the page's pattern, `/blog/{slug}` |
 * | `params` | the captured segments by name; a rest (`{...path}`) as an array of segments |
 * | `query` | the query values the pattern captures (`?q={query}`), and only those |
 * | `search` | every value of the request's query string |
 * | `lang` | the language the address names — the project's default when it names none |
 * | `path` | the request's path without its language: `/blog/x` for `/ru/blog/x` |
 * | `addressing` | how addresses name the language, and the project's languages — for the routing hooks, not for a block ({@link languages|language addressing}) |
 *
 * For `/ru/blog/hello?page=2` against `/blog/{slug}`, in a project whose default is English:
 *
 * ```ts
 * const route: IRouteMatch = {
 *   pattern: '/blog/{slug}',
 *   params: { slug: 'hello' },
 *   query: {},
 *   search: { page: '2' },
 *   lang: 'ru',
 *   path: '/blog/hello',
 *   addressing: { scheme: 'prefix', languages: ['en', 'ru'], defaultLanguage: 'en' },
 * };
 * ```
 */

/**
 * What the request URL said to the page's route pattern: named segments (`{slug}`), a rest
 * segment (`{...path}`, an array) and captured query values (`?q={query}`). Stamped into the
 * envelope by the server render; a page reads it with `useRoute()`.
 */
export interface IRouteMatch {
  readonly pattern: string;
  readonly params: Readonly<Record<string, string | string[]>>;
  readonly query: Readonly<Record<string, string>>;
  /** the language the address names (ISO 639-1); the project's default when the URL names none */
  readonly lang?: string;
  /** how addresses name the language, and the project's languages — read by the routing hooks
   *  (`useHref`, `useLanguages`); a block has no business with it */
  readonly addressing?: IAddressing;
  /** the request's path without its language (`/blog/x` for `/ru/blog/x`) */
  readonly path?: string;
  /** every value of the request's query string (`query` holds only those the pattern captures) */
  readonly search?: Readonly<Record<string, string>>;
}

export interface IBlueprint extends IBlueprintNode {
  readonly pattern: string;
  /** the route match of the current request (server-stamped; absent in a bare static build) */
  readonly route?: IRouteMatch;
  /**
   * Module rendered in place of a branch that failed. Optional because a page document may simply
   * not name one — every reader already guards, and the boot envelope has always been typed that
   * way (the manager used to take it through a cast).
   */
  readonly fallback?: string;
}

export interface IWithPage {
  readonly page: IBlueprint;
}
