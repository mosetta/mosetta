import type { ISiteManifestRoute } from './manifest';

export const SITEMAP_PROJECTION_PATH = 'sitemap-pages.json';

export interface IPublishedSitemapPage {
  readonly pattern: string;
  readonly date?: string;
}

export interface ISitemapDocument {
  readonly ssr?: unknown;
  readonly meta?: { readonly noindex?: unknown; readonly date?: unknown };
}

const concrete = (pattern: string): boolean => !pattern.includes('{') && !pattern.includes('?') && !pattern.startsWith('/_');

export function isIndexableRoute(pattern: string, doc: ISitemapDocument | null): boolean {
  return doc?.ssr === true && doc.meta?.noindex !== true && concrete(pattern);
}

export async function publishedSitemapPages(
  routes: readonly ISiteManifestRoute[], read: (route: ISiteManifestRoute) => Promise<ISitemapDocument | null>,
): Promise<IPublishedSitemapPage[]> {
  const candidates = routes.filter((route) => concrete(route.pattern));
  const pages: (IPublishedSitemapPage | undefined)[] = Array.from({ length: candidates.length }, () => undefined);
  let next = 0;
  const collect = async (): Promise<void> => {
    while (next < candidates.length) {
      const index = next++;
      const route = candidates[index];
      const doc = await read(route);
      if (isIndexableRoute(route.pattern, doc)) {
        const date = doc?.meta?.date;
        pages[index] = { pattern: route.pattern, ...(typeof date === 'string' ? { date } : {}) };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, candidates.length) }, collect));
  return pages.filter((page): page is IPublishedSitemapPage => page !== undefined);
}
