import type { ISiteManifestRoute } from '@mosetta/content/manifest';
import { publishedSitemapPages, SITEMAP_PROJECTION_PATH } from '@mosetta/content/sitemap';
import type { IPublishedSitemapPage, ISitemapDocument } from '@mosetta/content/sitemap';
import { ServerProtocolError } from '../errors';

export async function sitemapFor(
  handle: { get(key: string): Promise<Response> } | null,
  routes: readonly ISiteManifestRoute[],
  source: { generation?: string; page(route: ISiteManifestRoute): Promise<unknown> },
): Promise<readonly IPublishedSitemapPage[]> {
  if (!handle || !routes.length) return [];
  const projected = await handle.get(SITEMAP_PROJECTION_PATH);
  if (projected.ok) {
    const view = await projected.json().catch(() => null) as { version?: unknown; generation?: unknown; pages?: IPublishedSitemapPage[] } | null;
    if (view?.version === 1 && view.generation === source.generation && Array.isArray(view.pages)) {
      const allowed = new Set(routes.map((route) => route.pattern));
      if (view.pages.every((page) => page && allowed.has(page.pattern) && (page.date === undefined || typeof page.date === 'string'))) return view.pages;
    }
  } else {
    await projected.body?.cancel();
    if (![403, 404].includes(projected.status)) throw new ServerProtocolError({ appErrorType: 'SITEMAP_UNAVAILABLE', message: 'Published sitemap unavailable', status: 503 });
  }
  // Older connectors and raw development content have no virtual sitemap projection.
  return publishedSitemapPages(routes, (route) => source.page(route) as Promise<ISitemapDocument | null>);
}
