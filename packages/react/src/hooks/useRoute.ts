/**
 * @doc useRoute
 *
 * What the address said to the page's {@link @mosetta/core/routing|route pattern}: the captured
 * segments (`{slug}`), a rest (`{...path}`) as an array, the captured query values — as the server
 * matched them, and the same in the browser after a shallow move to another page. Null in a realm
 * the server did not stamp (a bare static build).
 *
 * `useRouteParam(name)` gives one parameter as a string — a rest joined with `/` — or null when
 * the pattern captures no such name.
 */

/**
 * @example An article by its slug
 *
 * ```tsx
 * // the page's pattern is /blog/{slug}; the address /blog/hello
 * const slug = useRouteParam('slug'); // 'hello'
 * const route = useRoute(); // { pattern: '/blog/{slug}', params: { slug: 'hello' }, query: {} }
 * ```
 */
import type { IRouteMatch } from '@mosetta/core';
import { usePageValue } from './usePage';

const selectRoute = (page: { route?: IRouteMatch }): IRouteMatch | null => page.route ?? null;

/**
 * What the request URL said to the page's route pattern: `{slug}` segments, a `{...rest}` array,
 * captured query values. Null in a realm the server did not stamp (a bare static build).
 */
export function useRoute(): IRouteMatch | null {
  return usePageValue(selectRoute);
}

/** one named parameter, or null; a rest parameter joins its segments with `/` */
export function useRouteParam(name: string): string | null {
  const route = useRoute();
  const value = route?.params[name];
  return value === undefined ? null : Array.isArray(value) ? value.join('/') : value;
}
