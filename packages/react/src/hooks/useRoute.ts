import type { IRouteMatch } from '@distrojs/core';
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
